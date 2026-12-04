import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { fmtMoney } from '../../lib/api';
import { CUSTOMER_METHOD_LABELS, customerDisplayRequest } from '../../lib/customer-display';
import Uni5PayQrCard from '../../components/Uni5PayQrCard';
import { StripePayElements } from '../../components/StripePayElements';

function credentials() {
  const url = new URL(window.location.href);
  const id = url.searchParams.get('display') || '';
  if (!/^[a-f0-9]{32}$/.test(id)) return null;
  const supplied = new URLSearchParams(url.hash.slice(1)).get('token');
  const key = `customer_display_token_${id}`;
  try {
    if (supplied) {
      sessionStorage.setItem(key, supplied);
      url.hash = '';
      window.history.replaceState(window.history.state, '', url.href);
    }
    const token = supplied || sessionStorage.getItem(key);
    return token ? { id, token } : null;
  } catch (error) {
    console.error('[customer-display] Koppeling bewaren mislukt:', error);
    throw new Error('Sta sessieopslag toe om dit klantenscherm veilig te koppelen.');
  }
}

export default function CustomerDisplay() {
  const [access] = useState(() => {
    try { return { pair: credentials() }; } catch (error) { return { error: error.message }; }
  });
  const [data, setData] = useState(null);
  const [error, setError] = useState(access.error || '');
  const [busy, setBusy] = useState(false);
  const [chosenRevision, setChosenRevision] = useState(null);
  useEffect(() => {
    if (!access.pair) return undefined;
    let active = true;
    let timer;
    let controller;
    const poll = async () => {
      controller = new AbortController();
      try {
        const next = await customerDisplayRequest(access.pair.id, access.pair.token, '', { signal: controller.signal });
        if (!active) return;
        setData(next); setError('');
      } catch (failure) {
        if (!active) return;
        setData(null);
        setError('Verbinding met de kassa onderbroken. Wacht op de medewerker; betaal niet opnieuw.');
        console.warn('[customer-display] Ophalen mislukt:', failure.message);
      }
      if (active) timer = setTimeout(poll, 500);
    };
    const hidePrivateData = () => { if (document.visibilityState === 'hidden') setData(null); };
    document.addEventListener('visibilitychange', hidePrivateData);
    poll();
    return () => { active = false; clearTimeout(timer); controller?.abort(); document.removeEventListener('visibilitychange', hidePrivateData); };
  }, [access.pair]);
  const state = data?.connected ? data.state : null;
  const payment = state?.payment;
  const choose = async (method) => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await customerDisplayRequest(access.pair.id, access.pair.token, '/method', {
        method: 'POST', body: JSON.stringify({ revision: state.revision, method }),
      });
      setChosenRevision(state.revision);
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  };
  const idle = !state || state.stage === 'idle';
  return <main className="min-h-[100dvh] bg-slate-50 p-4 text-slate-900 sm:p-8" data-testid="customer-display">
    <header className="mx-auto mb-8 flex max-w-5xl flex-wrap items-center justify-between gap-3">
      <h1 className="min-w-0 break-words text-xl font-black">{data?.company_name || 'SuriRent'}</h1>
      {data && <span className="text-sm text-slate-500">{data.name} · {data.connected ? 'Verbonden' : 'Wachten op kassa'}</span>}
    </header>
    <section className="mx-auto max-w-5xl">
      {idle ? <div className="flex min-h-[65dvh] flex-col items-center justify-center text-center">
        <p className="mb-4 text-4xl font-black sm:text-6xl">Welkom bij {data?.company_name || 'SuriRent'}</p>
        <p className="text-lg text-slate-500">{!access.pair ? 'Koppel dit scherm via Snel toevoegen → Klantenscherm op de kassa.' : 'De kassamedewerker helpt u zo verder.'}</p>
      </div> : <>
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
          <div><p className="text-sm font-bold uppercase tracking-widest text-orange-600">Uw financieel overzicht</p>
            <h2 className="mt-2 text-3xl font-black">{state.tenant_name}</h2><p className="text-slate-500">Appartement {state.apartment}</p></div>
          <div className="max-w-full rounded-2xl bg-slate-900 px-6 py-4 text-white">
            <p className="text-sm">{state.stage === 'overview' ? 'Totaal openstaand' : 'Te betalen'}</p>
            <p className="break-words text-2xl font-black text-orange-400 sm:text-3xl">{fmtMoney(state.total, state.currency)}</p>
          </div>
        </div>
        {state.stage === 'receipt' ? <div role="status" className="rounded-3xl bg-emerald-50 p-10 text-center text-emerald-900">
          <h2 className="text-4xl font-black">Betaling ontvangen</h2><p className="mt-4">Uw betaling is verwerkt. Bedankt!</p>
          {state.receipt_number && <p className="mt-2 font-bold">Kwitantie {state.receipt_number}</p>}
        </div> : <>
          {!payment && <div className="mb-6 space-y-3">{state.lines.map((line) => <div key={line.key}
            className={`flex items-center justify-between gap-4 rounded-2xl border-2 p-4 ${line.selected ? 'border-orange-500 bg-orange-50' : 'border-slate-100 bg-white'}`}>
            <span className="min-w-0 flex-1 break-words">{line.selected ? '✓ ' : ''}{line.label}</span><strong className="shrink-0">{fmtMoney(line.amount, state.currency)}</strong>
          </div>)}</div>}
          {state.stage === 'pay' && <p role="status" className="text-center text-slate-500">U ziet live welke facturen en welk bedrag de medewerker selecteert.</p>}
          {state.stage === 'method' && !payment && <>
            <h2 className="mb-4 text-center text-2xl font-black">Hoe wilt u betalen?</h2>
            <div className="flex flex-wrap justify-center gap-4">{state.methods.map((method) => <button key={method} type="button"
              onClick={() => choose(method)} disabled={busy || data.choosing || chosenRevision === state.revision} data-testid={`customer-method-${method}`}
              className="min-h-24 w-full rounded-2xl bg-white p-5 text-xl font-black shadow-sm ring-2 ring-orange-200 disabled:opacity-50 sm:w-56">
              {CUSTOMER_METHOD_LABELS[method]}
            </button>)}</div>
            {(busy || data.choosing || chosenRevision === state.revision) && <p role="status" className="mt-4 text-center">Uw keuze wordt naar de kassa gestuurd...</p>}
          </>}
          {state.stage === 'confirm' && <p role="status" className="rounded-2xl bg-orange-50 p-6 text-center font-bold">Wacht op de bevestiging van de kassamedewerker. Dit is nog geen betaalbewijs.</p>}
          {payment && <div className="mx-auto max-w-lg rounded-3xl bg-white p-5 shadow-sm">
            {payment.kind === 'loading' && <p role="status" className="py-12 text-center font-bold">Betaling voorbereiden...</p>}
            {payment.kind === 'qr' && payment.qr_image && <Uni5PayQrCard qrImage={payment.qr_image} mode={payment.mode} />}
            {payment.kind !== 'qr' && payment.mode === 'test' && <p className="mb-3 text-center text-xs font-bold uppercase text-amber-700">Testmodus</p>}
            {payment.url && <>
              {payment.method === 'mope' && <div className="my-4 flex justify-center"><QRCodeSVG value={payment.url} size={240} /></div>}
              <a href={payment.url} target="_blank" rel="noopener noreferrer"
                className="my-4 flex min-h-14 items-center justify-center rounded-xl bg-orange-500 px-4 font-black text-white">
                Open {CUSTOMER_METHOD_LABELS[payment.method]} betaalpagina
              </a>
            </>}
            {payment.kind === 'card' && payment.publishable_key && payment.client_secret && <StripePayElements
              key={payment.client_secret} publishableKey={payment.publishable_key} clientSecret={payment.client_secret}
              amountLabel={payment.amount_label} returnUrl={window.location.href} onPaid={() => {}} />}
            {payment.message && <p role={payment.kind === 'error' ? 'alert' : 'status'} className="mt-4 text-center text-sm text-slate-600">{payment.message}</p>}
            {payment.kind === 'error' && <p className="mt-3 text-center text-sm font-bold text-red-700">Heeft u al betaald? Betaal niet opnieuw en meld dit aan de kassamedewerker.</p>}
            {payment.kind !== 'error' && <p className="mt-4 text-center text-sm text-slate-500">De kassa controleert uw betaling automatisch. Sluit dit scherm niet tijdens het betalen.</p>}
          </div>}
        </>}
      </>}
      {error && <p role="alert" className="mt-6 rounded-xl bg-red-50 p-4 text-center text-red-800">{error}</p>}
    </section>
  </main>;
}
