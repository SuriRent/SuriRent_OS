import { CheckoutBrandHeader } from './CheckoutBrandHeader';

export default function Uni5PayQrCard({ qrImage, mode, compact = false, children }) {
  return (
    <div className="mx-auto w-full max-w-sm overflow-hidden rounded-[2rem] bg-gradient-to-br from-[#FF1522] via-[#EE0012] to-[#C90010] p-3 pb-5 text-center shadow-[0_16px_40px_-20px_rgba(190,0,10,0.65)]" data-testid="uni5pay-qr-card">
      <div className={`rounded-[1.4rem] bg-white px-4 pb-3 ${compact ? 'pt-10' : 'pt-4'}`}>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <p className="text-xl font-black tracking-tight text-slate-900">Wij accepteren</p>
          {mode === 'test' && <span className="rounded-lg bg-amber-100 px-2 py-1 text-[10px] font-black uppercase tracking-widest text-amber-800">Testmodus</span>}
        </div>
        <img src="/payment-logos/uni5pay.webp" alt="Uni5Pay+" className="mx-auto mt-2 h-auto w-full max-w-64 object-contain" />
        {qrImage && <img src={qrImage} alt="Uni5Pay QR-code" className="mx-auto mt-3 aspect-square w-full max-w-60 object-contain" data-testid="uni5pay-qr" />}
        <div className="mt-3 flex justify-center border-t border-slate-100 pt-3 [&>div]:mb-0">
          <CheckoutBrandHeader light testid="uni5pay-qr-merchant" />
        </div>
      </div>
      {children || <p className="mt-4 text-xl font-black tracking-tight text-white sm:text-2xl">Scan om te betalen</p>}
    </div>
  );
}
