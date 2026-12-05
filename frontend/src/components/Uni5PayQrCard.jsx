import { CheckoutBrandHeader } from './CheckoutBrandHeader';
import { Loader2 } from 'lucide-react';

export default function Uni5PayQrCard({ qrImage, mode, compact = false, fullscreenMobile = false, loading = false, children }) {
  return (
    <div className={`mx-auto w-full max-w-sm overflow-hidden rounded-[2rem] bg-gradient-to-br from-[#FF1522] via-[#EE0012] to-[#C90010] p-3 pb-5 text-center shadow-[0_16px_40px_-20px_rgba(190,0,10,0.65)]${fullscreenMobile ? ' shrink-0 uni5pay-qr-fullscreen' : ''}`} data-testid="uni5pay-qr-card">
      <div className={`uni5pay-qr-paper rounded-[1.4rem] bg-white px-4 pb-3 ${compact ? 'pt-10' : 'pt-4'}`}>
        <div className="flex shrink-0 flex-wrap items-center justify-center gap-2">
          <p className="text-xl font-black tracking-tight text-slate-900">Wij accepteren</p>
          {mode === 'test' && <span className="rounded-lg bg-amber-100 px-2 py-1 text-[10px] font-black uppercase tracking-widest text-amber-800">Testmodus</span>}
        </div>
        <img src="/payment-logos/uni5pay.webp" alt="Uni5Pay+" className="mx-auto mt-2 h-auto w-full max-w-64 shrink-0 object-contain" />
        <div className="uni5pay-qr-window">
          {qrImage ? <img src={qrImage} alt="Uni5Pay QR-code" className="mx-auto mt-3 aspect-square w-full max-w-60 object-contain" data-testid="uni5pay-qr" />
            : loading ? <div role="status" className="uni5pay-qr-loading mx-auto mt-3 flex aspect-square w-full max-w-60 flex-col items-center justify-center gap-3 text-sm font-bold text-slate-500">
              <Loader2 className="h-8 w-8 animate-spin" /> QR-code laden...
            </div> : <p className="py-6 text-sm text-slate-500">QR-code niet beschikbaar</p>}
        </div>
        <div className="mt-3 flex shrink-0 justify-center border-t border-slate-100 pt-3 [&>div]:mb-0">
          <CheckoutBrandHeader light testid="uni5pay-qr-merchant" />
        </div>
      </div>
      {children || <p className="mt-4 shrink-0 text-xl font-black tracking-tight text-white sm:text-2xl">{loading ? 'QR-code wordt opgehaald' : 'Scan om te betalen'}</p>}
    </div>
  );
}
