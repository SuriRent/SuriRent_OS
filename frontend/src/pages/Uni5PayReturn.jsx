import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Loader2 } from 'lucide-react';

export default function Uni5PayReturn() {
  const { pathname } = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    window.__hidePwaSplash?.();
    // The payment opens with noopener; window.opener is intentionally unavailable.
    window.close();
    const timer = setTimeout(() => navigate(pathname, { replace: true }), 300);
    return () => clearTimeout(timer);
  }, [navigate, pathname]);

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
      <div role="status" className="rounded-3xl bg-white p-8 text-center shadow-lg">
        <Loader2 className="mx-auto h-8 w-8 animate-spin text-[#FF5C00]" aria-hidden="true" />
        <h1 className="mt-4 text-xl font-black text-slate-900">Terug naar uw betaling</h1>
        <p className="mt-2 text-sm text-slate-600">U keert automatisch terug naar de kiosk.</p>
        <a href={pathname} className="mt-5 inline-block font-bold text-[#D94B00] underline">
          Terug naar de kiosk
        </a>
      </div>
    </main>
  );
}
