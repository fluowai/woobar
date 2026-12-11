import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle, Copy, Loader2, QrCode, X, AlertTriangle } from 'lucide-react';
import { publicApi } from '../lib/api';
import { cn, formatBRL } from '../lib/utils';

interface PixPaymentModalProps {
  payment: any;
  onApproved: (payment: any) => void;
  onClose: () => void;
}

/**
 * Modal de pagamento PIX (CajuPay ou Mercado Pago): exibe o QR code,
 * o copia-e-cola e faz polling do status público até `approved`.
 * A aprovação também chega por webhook + broadcast WS no servidor; o
 * polling aqui é a confirmação visível para quem está no caixa/totem.
 */
export default function PixPaymentModal({ payment, onApproved, onClose }: PixPaymentModalProps) {
  const [status, setStatus] = useState<string>(payment?.status || 'pending');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [remaining, setRemaining] = useState('');
  const approvedRef = useRef(false);

  const qrSrc = (() => {
    const b64 = String(payment?.qr_code_base64 || '');
    if (b64.startsWith('data:')) return b64;
    if (b64) return `data:image/png;base64,${b64}`;
    const url = String(payment?.ticket_url || '');
    if (url.startsWith('http')) return url;
    return '';
  })();

  useEffect(() => {
    const tick = () => {
      const exp = payment?.expires_at ? new Date(payment.expires_at).getTime() : 0;
      if (!exp) { setRemaining(''); return; }
      const diff = Math.max(0, exp - Date.now());
      const m = Math.floor(diff / 60000);
      const s = Math.floor((diff % 60000) / 1000);
      setRemaining(`${m}:${String(s).padStart(2, '0')}`);
      if (diff <= 0) setStatus(prev => (prev === 'pending' ? 'expired' : prev));
    };
    tick();
    const clock = setInterval(tick, 1000);
    return () => clearInterval(clock);
  }, [payment?.expires_at]);

  useEffect(() => {
    if (!payment?.id || status !== 'pending') return;
    let stopped = false;
    const poll = async () => {
      try {
        const data = await publicApi.getPublicPaymentStatus(payment.id);
        if (stopped) return;
        if (data?.status === 'approved' && !approvedRef.current) {
          approvedRef.current = true;
          setStatus('approved');
          onApproved(data);
        } else if (data?.status && data.status !== 'pending') {
          setStatus(data.status);
        }
      } catch {
        // Rede instável: ignora e tenta de novo no próximo ciclo.
      }
    };
    poll();
    const timer = setInterval(poll, 3000);
    return () => { stopped = true; clearInterval(timer); };
  }, [payment?.id, status, onApproved]);

  const copyCode = async () => {
    const code = String(payment?.qr_code || '');
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Não foi possível copiar. Selecione o código manualmente.');
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-end md:items-center justify-center md:p-4" onClick={onClose}>
      <div onClick={e => e.stopPropagation()} className="bg-white rounded-t-3xl md:rounded-3xl w-full max-w-md max-h-[92vh] overflow-y-auto shadow-2xl p-6 text-center">
        <div className="flex justify-between items-start">
          <h2 className="text-2xl font-bold flex items-center gap-2"><QrCode className="w-6 h-6 text-orange-500" />Pagar com PIX</h2>
          <button onClick={onClose} className="p-2 rounded-full bg-stone-100"><X className="w-5 h-5" /></button>
        </div>

        {status === 'approved' ? (
          <div className="py-8">
            <CheckCircle className="w-20 h-20 mx-auto text-emerald-500" />
            <p className="text-2xl font-bold mt-4">Pagamento confirmado!</p>
            <p className="text-stone-500 mt-1">{formatBRL(Number(payment?.amount || 0))} recebido via PIX.</p>
          </div>
        ) : status === 'expired' ? (
          <div className="py-8">
            <AlertTriangle className="w-20 h-20 mx-auto text-amber-500" />
            <p className="text-2xl font-bold mt-4">QR Code expirado</p>
            <p className="text-stone-500 mt-1">Gere uma nova cobrança para tentar novamente.</p>
            <button onClick={onClose} className="mt-6 px-6 py-3 bg-stone-900 text-white rounded-xl font-bold">Fechar</button>
          </div>
        ) : (
          <>
            <p className="text-4xl font-black mt-4">{formatBRL(Number(payment?.amount || 0))}</p>
            {remaining && <p className="text-sm text-stone-500 mt-1">Expira em {remaining}</p>}
            {qrSrc ? (
              <img src={qrSrc} alt="QR Code PIX" className="w-64 h-64 mx-auto mt-4 rounded-2xl border" />
            ) : (
              <div className="w-64 h-64 mx-auto mt-4 rounded-2xl border flex items-center justify-center bg-stone-50">
                <Loader2 className="w-8 h-8 animate-spin text-stone-400" />
              </div>
            )}
            <p className="text-sm text-stone-500 mt-4">Escaneie o QR Code com o app do seu banco ou copie o código abaixo:</p>
            <div className="mt-3 bg-stone-50 border rounded-2xl p-3 text-left">
              <p className="text-xs font-mono break-all text-stone-700">{payment?.qr_code || '—'}</p>
              <button onClick={copyCode} className={cn('mt-3 w-full py-3 rounded-xl font-bold flex items-center justify-center gap-2', copied ? 'bg-emerald-600 text-white' : 'bg-stone-900 text-white')}>
                <Copy className="w-4 h-4" />{copied ? 'Copiado!' : 'Copiar código PIX'}
              </button>
            </div>
            {error && <p className="text-red-600 text-sm mt-3">{error}</p>}
            <p className="text-sm text-stone-500 mt-4 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />Aguardando confirmação do pagamento...
            </p>
            <button onClick={onClose} className="mt-4 text-sm font-bold text-stone-500 underline">Cancelar pagamento</button>
          </>
        )}
      </div>
    </div>
  );
}
