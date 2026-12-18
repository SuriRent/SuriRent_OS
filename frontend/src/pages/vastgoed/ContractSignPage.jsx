import { useState, useEffect, useCallback } from 'react';
import { useParams } from 'react-router-dom';
import { Building2, Check, Loader2, Home, ShieldCheck, FileText } from 'lucide-react';
import { api, formatError, fmtMoney } from '../../lib/api';
import { setIosStatusBar } from '../../lib/ios-status-bar';
import ContractPdfViewer from '../../components/ContractPdfViewer';
import SignaturePad from '../../components/SignaturePad';

export default function ContractSignPage() {
  const { token } = useParams();
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const [sig, setSig] = useState('');
  const [showContract, setShowContract] = useState(false);
  const closeContract = useCallback(() => setShowContract(false), []);

  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const previousHtmlColor = html.style.backgroundColor;
    const previousBodyColor = body.style.backgroundColor;
    const themeColors = [...document.querySelectorAll('meta[name="theme-color"]')]
      .map((meta) => [meta, meta.getAttribute('content')]);
    html.style.backgroundColor = '#FFF7F0';
    body.style.backgroundColor = '#FFF7F0';
    setIosStatusBar('#FFF7F0');
    return () => {
      html.style.backgroundColor = previousHtmlColor;
      body.style.backgroundColor = previousBodyColor;
      themeColors.forEach(([meta, color]) => {
        if (color === null) meta.removeAttribute('content');
        else meta.setAttribute('content', color);
      });
    };
  }, []);

  useEffect(() => {
    document.title = 'Contract ondertekenen';
    api.get(`/contracts/sign/${token}`)
      .then((r) => {
        setInfo(r.data);
        setName(r.data?.tenant?.name || '');
        if (r.data?.already_signed) setDone(true);
      })
      .catch((e) => setError(formatError(e, 'Link ongeldig of verlopen')))
      .finally(() => setLoading(false));
  }, [token]);

  const submit = async () => {
    if (!name || name.length < 2) return setError('Vul uw volledige naam in');
    if (!sig) return setError('Zet eerst uw handtekening');
    setSubmitting(true); setError('');
    try {
      await api.post(`/contracts/sign/${token}`, { signed_by: name, accept: true, signature_png: sig, signed_via: 'link' });
      setDone(true);
    } catch (e) { setError(formatError(e)); }
    finally { setSubmitting(false); }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-[#FFF7F0] flex items-center justify-center">
        <Loader2 className="w-10 h-10 text-[#FF5C00] animate-spin" />
      </div>
    );
  }
  if (error && !info) {
    return (
      <div className="min-h-screen bg-[#FFF7F0] flex items-center justify-center p-6">
        <div className="bg-white rounded-3xl shadow-xl p-8 max-w-md text-center">
          <p className="text-lg font-bold text-red-600 mb-2">Link ongeldig</p>
          <p className="text-sm text-slate-500">{error}</p>
        </div>
      </div>
    );
  }
  const { contract, tenant, apartment } = info;
  const apiBase = `${process.env.REACT_APP_BACKEND_URL || ''}/api`;
  const contractPdf = `${apiBase}/contracts/sign/${encodeURIComponent(token)}/pdf`;

  if (done) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-[#FFF7F0] to-[#FFEAD3] flex items-center justify-center p-6">
        <div className="bg-white rounded-3xl shadow-2xl p-8 max-w-lg w-full text-center">
          <div className="w-20 h-20 rounded-full bg-emerald-100 flex items-center justify-center mx-auto mb-4">
            <Check className="w-12 h-12 text-emerald-600" strokeWidth={3} />
          </div>
          <h1 className="text-3xl font-black text-slate-900 mb-2">Bedankt!</h1>
          <p className="text-slate-500 mb-6">Het contract is succesvol ondertekend.</p>
          <a href={contractPdf} target="_blank" rel="noreferrer"
            data-testid="sign-download"
            className="inline-flex items-center gap-2 px-6 py-3 bg-[#FF5C00] hover:bg-[#E05200] text-white font-bold rounded-xl">
            <FileText className="w-4 h-4" /> Download contract (PDF)
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-[#FFF7F0] to-[#FFEAD3] py-10 px-4">
      <div className="max-w-2xl mx-auto">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-[#FF8A3D] to-[#C74600] flex items-center justify-center p-2 shadow-lg">
            <img loading="lazy" src="/kiosk-icons/mark-white.png" alt="SuriRent" className="w-full h-full object-contain" />
          </div>
          <div>
            <p className="text-lg font-black text-slate-900">{contract.landlord || 'SuriRent N.V.'}</p>
            <p className="text-xs text-[#FF5C00] font-bold uppercase tracking-widest">Contract Ondertekening</p>
          </div>
        </div>

        <div className="bg-white rounded-3xl shadow-xl p-6 sm:p-8">
          <h1 className="text-3xl font-black text-slate-900 mb-1 tracking-tight">Huurovereenkomst</h1>
          <p className="text-sm text-slate-500 mb-6">Nr. {contract.contract_number}</p>

          {info.deposit_warning && <p role="alert" data-testid="sign-deposit-warning"
            className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-bold text-amber-800">
            {info.deposit_warning} Neem contact op met de verhuurder voordat u ondertekent.
          </p>}

          <div className="space-y-4 mb-6">
            <div className="flex items-start gap-3 p-3 bg-slate-50 rounded-xl">
              <Home className="w-5 h-5 text-[#FF5C00] mt-0.5 shrink-0" />
              <div>
                <p className="text-xs uppercase tracking-widest font-bold text-slate-500">Object</p>
                <p className="font-bold text-slate-900">Appt. {apartment.number} — {apartment.address}</p>
                <p className="text-sm text-slate-600">{fmtMoney(apartment.rent_amount, apartment.currency)} / maand</p>
              </div>
            </div>
            <div className="flex items-start gap-3 p-3 bg-slate-50 rounded-xl">
              <Building2 className="w-5 h-5 text-[#FF5C00] mt-0.5 shrink-0" />
              <div>
                <p className="text-xs uppercase tracking-widest font-bold text-slate-500">Periode</p>
                <p className="font-bold text-slate-900">Vanaf {contract.start_date}{contract.end_date ? ` tot ${contract.end_date}` : ' — onbepaalde tijd'}</p>
                <p className="text-sm text-slate-600">Betaaldag: {contract.payment_day}e van de maand</p>
              </div>
            </div>
            {contract.deposit_amount > 0 && (
              <div className="flex items-start gap-3 p-3 bg-slate-50 rounded-xl">
                <ShieldCheck className="w-5 h-5 text-[#FF5C00] mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs uppercase tracking-widest font-bold text-slate-500">Borg</p>
                  <p className="font-bold text-slate-900">{fmtMoney(contract.deposit_amount, apartment.currency)}</p>
                </div>
              </div>
            )}
          </div>

          <div className="mb-6">
            <button type="button" onClick={() => setShowContract(true)}
              data-testid="sign-preview-pdf"
              className="inline-flex items-center gap-2 text-sm text-[#FF5C00] font-bold hover:underline">
              <FileText className="w-4 h-4" /> Bekijk volledig contract (PDF)
            </button>
          </div>

          {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-600 rounded-xl text-sm">{error}</div>}

          <div className="space-y-3 mb-5">
            <div>
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Volledige naam</label>
              <input value={name} onChange={(e) => setName(e.target.value)} data-testid="sign-name"
                className="w-full mt-1 h-12 px-4 rounded-xl border-2 border-slate-200 focus:border-[#FF5C00] outline-none" />
            </div>
            <div data-testid="sign-pad">
              <label className="text-xs font-bold uppercase tracking-widest text-slate-500">Handtekening</label>
              <div className="mt-1"><SignaturePad height={150} onChange={(url, has) => setSig(has ? url : '')} /></div>
            </div>
            {showContract && <ContractPdfViewer url={contractPdf} onClose={closeContract} />}
          </div>

          <p className="mb-4 text-sm text-slate-700">
            Door op Ondertekenen te drukken gaat u akkoord met de voorwaarden van deze huurovereenkomst
            en bevestigt u dat de gegevens kloppen.
          </p>
          <button onClick={submit} disabled={submitting || !name || !sig} data-testid="sign-submit"
            className="w-full h-14 bg-[#FF5C00] hover:bg-[#E05200] text-white font-black rounded-xl text-lg flex items-center justify-center gap-2 shadow-[0_15px_30px_-10px_rgba(255,92,0,0.5)] disabled:opacity-50">
            {submitting ? <Loader2 className="w-5 h-5 animate-spin" /> : <Check className="w-5 h-5" />}
            Ondertekenen
          </button>
          <p className="text-center text-xs text-slate-400 mt-4">
            Door te ondertekenen wordt uw naam en huidige datum/tijd vastgelegd als digitale handtekening.
          </p>
        </div>
      </div>
    </div>
  );
}
