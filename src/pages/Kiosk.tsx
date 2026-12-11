import React, { useEffect, useMemo, useState } from 'react';
import { Search, Plus, Minus, ShoppingCart, ArrowLeft, CheckCircle, CreditCard, QrCode, Store } from 'lucide-react';
import { publicApi } from '../lib/api';
import { cn } from '../lib/utils';

export default function Kiosk() {
  const [catalog, setCatalog] = useState<any>({ establishment: { name: 'Woobar' }, products: [] });
  const [category, setCategory] = useState('Todos');
  const [search, setSearch] = useState('');
  const [cart, setCart] = useState<Record<string, number>>({});
  const [step, setStep] = useState<'menu'|'checkout'|'success'>('menu');
  const [customer, setCustomer] = useState('');
  const [payment, setPayment] = useState('counter');
  const [result, setResult] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notConfigured, setNotConfigured] = useState(false);
  // O totem é por estabelecimento: o slug vem da URL (?slug=meu-bar).
  // Sem slug válido o servidor responde 404 e o totem mostra o estado
  // "não configurado" — nunca o cardápio de outro bar (G15).
  const [slug] = useState(() => new URLSearchParams(window.location.search).get('slug') || '');

  useEffect(() => {
    publicApi.getKioskCatalog(slug || undefined).then(setCatalog).catch((e:any)=>{
      setError(e.message);
      if (/n[aã]o encontrado/i.test(e.message || '')) setNotConfigured(true);
    });
  }, [slug]);
  const categories = useMemo(() => ['Todos', ...Array.from(new Set(catalog.products.map((p:any)=>p.category).filter(Boolean)))], [catalog.products]) as string[];
  const visible = catalog.products.filter((p:any) => (category==='Todos'||p.category===category) && p.name.toLowerCase().includes(search.toLowerCase()));
  const count = (Object.values(cart) as number[]).reduce((a, b) => a + b, 0);
  const total = catalog.products.reduce((sum:number,p:any)=>sum+(cart[p.id]||0)*Number(p.price),0);
  const change = (id:string, delta:number) => setCart(prev => { const qty=Math.max(0,(prev[id]||0)+delta); const next={...prev}; if(qty) next[id]=qty; else delete next[id]; return next; });
  const finish = async () => { setBusy(true); setError(''); try { const order=await publicApi.createKioskOrder({ slug, customer_name: customer||'Cliente Totem', payment_method: payment, items:Object.entries(cart).map(([product_id,quantity])=>({product_id,quantity})) }); setResult(order); setStep('success'); setCart({}); } catch(e:any){setError(e.message);} finally{setBusy(false);} };
  const restart=()=>{setStep('menu');setResult(null);setCustomer('');setPayment('counter');};

  if(notConfigured) return <div className="min-h-screen bg-stone-100 flex items-center justify-center p-6"><div className="text-center max-w-md bg-white rounded-3xl shadow-sm border p-8"><Store className="w-12 h-12 mx-auto mb-4 text-orange-500"/><h1 className="text-2xl font-bold text-stone-900">Totem não configurado</h1><p className="text-stone-500 mt-2">Este totem ainda não está vinculado a um estabelecimento. Peça ao responsável o link do totem com o slug do bar (ex.: /totem?slug=meu-bar).</p></div></div>;

  if(step==='success') return <div className="min-h-screen bg-emerald-600 text-white flex items-center justify-center p-6"><div className="text-center max-w-lg"><CheckCircle className="w-24 h-24 mx-auto mb-6"/><h1 className="text-4xl md:text-6xl font-bold">Pedido recebido!</h1><p className="text-xl mt-4 opacity-90">Acompanhe pelo numero</p><div className="text-6xl md:text-8xl font-black my-8 tracking-widest">{result?.order_number}</div><p className="text-xl">Total: R$ {Number(result?.total).toFixed(2)}</p><button onClick={restart} className="mt-10 bg-white text-emerald-700 px-10 py-4 rounded-2xl font-bold text-lg">Novo pedido</button></div></div>;

  if(step==='checkout') return <div className="min-h-screen bg-stone-100"><header className="bg-white p-4 md:p-6 flex items-center gap-4 border-b"><button onClick={()=>setStep('menu')} className="p-3 rounded-xl bg-stone-100"><ArrowLeft/></button><div><h1 className="text-2xl font-bold">Finalizar pedido</h1><p className="text-stone-500">Revise e escolha como pagar</p></div></header><main className="max-w-4xl mx-auto p-4 md:p-8 grid lg:grid-cols-2 gap-6"><section className="bg-white rounded-3xl p-5 space-y-3">{catalog.products.filter((p:any)=>cart[p.id]).map((p:any)=><div key={p.id} className="flex items-center justify-between border-b py-3"><div><strong>{cart[p.id]}x {p.name}</strong><p className="text-stone-500">R$ {(cart[p.id]*p.price).toFixed(2)}</p></div><div className="flex items-center gap-3"><button onClick={()=>change(p.id,-1)} className="p-2 bg-stone-100 rounded-full"><Minus/></button><button onClick={()=>change(p.id,1)} className="p-2 bg-stone-900 text-white rounded-full"><Plus/></button></div></div>)}<div className="flex justify-between text-2xl font-bold pt-4"><span>Total</span><span>R$ {total.toFixed(2)}</span></div></section><section className="bg-white rounded-3xl p-5 space-y-5"><label className="block"><span className="font-bold block mb-2">Seu nome (opcional)</span><input value={customer} onChange={e=>setCustomer(e.target.value)} className="w-full p-4 text-lg rounded-xl border" placeholder="Como devemos chamar?"/></label><div><span className="font-bold block mb-2">Pagamento</span><div className="grid gap-3">{[['counter','Pagar no caixa',Store],['pix','PIX',QrCode],['card','Cartao no totem',CreditCard]].map(([v,l,I]:any)=><button key={v} onClick={()=>setPayment(v)} className={cn('p-4 rounded-2xl border-2 flex items-center gap-3 font-bold text-left',payment===v?'border-orange-500 bg-orange-50':'border-stone-200')}><I/>{l}</button>)}</div></div>{error&&<p className="text-red-600">{error}</p>}<button disabled={busy||!count} onClick={finish} className="w-full py-5 bg-orange-500 text-white rounded-2xl font-bold text-xl disabled:opacity-50">{busy?'Enviando...':'Confirmar pedido'}</button></section></main></div>;

  return <div className="min-h-screen bg-stone-100 pb-28"><header className="bg-orange-500 text-white p-5 md:p-8 sticky top-0 z-20 shadow-lg"><div className="max-w-7xl mx-auto flex flex-col md:flex-row md:items-center gap-4 justify-between"><div><p className="text-orange-100 font-bold">AUTOATENDIMENTO</p><h1 className="text-3xl md:text-5xl font-black">{catalog.establishment?.name}</h1></div><div className="relative w-full md:w-96"><Search className="absolute left-4 top-1/2 -translate-y-1/2"/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="O que voce deseja?" className="w-full pl-12 pr-4 py-4 rounded-2xl bg-white text-stone-900 text-lg"/></div></div></header><div className="sticky top-[154px] md:top-[128px] z-10 bg-white border-b p-3 flex gap-2 overflow-x-auto">{categories.map(c=><button key={c} onClick={()=>setCategory(c)} className={cn('px-6 py-3 rounded-full whitespace-nowrap font-bold',category===c?'bg-stone-900 text-white':'bg-stone-100')}>{c}</button>)}</div><main className="max-w-7xl mx-auto p-4 md:p-8 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 md:gap-6">{visible.map((p:any)=><article key={p.id} className="bg-white rounded-3xl overflow-hidden shadow-sm border flex sm:block"><img src={p.image} className="w-32 sm:w-full h-40 sm:h-48 object-cover"/><div className="p-4 flex-1"><h2 className="text-xl font-bold">{p.name}</h2><p className="text-stone-500 text-sm line-clamp-2 mt-1">{p.description}</p><div className="flex items-center justify-between mt-4"><strong className="text-xl text-orange-600">R$ {Number(p.price).toFixed(2)}</strong>{cart[p.id]?<div className="flex items-center gap-3"><button onClick={()=>change(p.id,-1)} className="p-2 rounded-full bg-stone-100"><Minus/></button><b>{cart[p.id]}</b><button onClick={()=>change(p.id,1)} className="p-2 rounded-full bg-stone-900 text-white"><Plus/></button></div>:<button onClick={()=>change(p.id,1)} className="p-3 rounded-xl bg-stone-900 text-white"><Plus/></button>}</div></div></article>)}</main>{error&&<div className="fixed bottom-24 left-4 right-4 bg-red-50 text-red-700 p-3 rounded-xl">{error}</div>}{count>0&&<div className="fixed bottom-0 inset-x-0 bg-white border-t p-4 z-30"><button onClick={()=>setStep('checkout')} className="max-w-3xl mx-auto w-full py-4 bg-orange-500 text-white rounded-2xl font-bold text-lg flex justify-center gap-3"><ShoppingCart/>Ver pedido · {count} itens · R$ {total.toFixed(2)}</button></div>}</div>;
}
