import { ArrowRight, Building2, Grid2X2, Monitor, UsersRound, Wallet } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useBrandedNavigate } from '../../lib/branded-nav';

const MANAGEMENT_ROLES = ['admin', 'boekhouder', 'superadmin'];

const destinations = [
  {
    id: 'beheer',
    name: 'Beheer',
    description: 'Beheer appartementen, huurders, contracten en administratie.',
    path: '/admin',
    icon: Building2,
    management: true,
  },
  {
    id: 'kiosk',
    name: 'Kiosk',
    description: 'Open de kiosk voor betalingen en dagelijkse acties.',
    path: '/kiosk',
    icon: Grid2X2,
  },
  {
    id: 'huurders',
    name: 'Huurdersomgeving',
    description: 'Open de omgeving voor huurders.',
    path: '/kiosk/huurder',
    icon: UsersRound,
  },
  {
    id: 'klantenscherm',
    name: 'Klantenscherm',
    description: 'Open het scherm dat klanten tijdens een betaling zien.',
    path: '/kiosk/klant',
    icon: Monitor,
  },
  {
    id: 'kasgeld',
    name: 'Kasgeld',
    description: 'Open het boekhoudkundige kasgeldoverzicht.',
    path: '/launcher/kasgeld',
    icon: Wallet,
    management: true,
  },
];

export default function WebLauncher() {
  const navigate = useBrandedNavigate();
  const { user } = useAuth();
  const canManage = MANAGEMENT_ROLES.includes(user?.role);
  const companyName = user?.active_company?.name || user?.company?.name;

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-8 text-slate-900 sm:px-8 sm:py-12">
      <div className="mx-auto max-w-6xl">
        <header className="mb-8 flex flex-wrap items-center justify-between gap-4 sm:mb-10">
          <div className="flex items-center gap-3">
            <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-orange-100 text-[#FF5C00]">
              <Grid2X2 className="h-6 w-6" aria-hidden="true" />
            </span>
            <div>
              <p className="text-sm font-bold uppercase tracking-[0.16em] text-[#FF5C00]">SuriRent</p>
              <h1 className="text-2xl font-black tracking-tight sm:text-3xl">Launcher</h1>
            </div>
          </div>
          {companyName && <p className="rounded-full border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-600">{companyName}</p>}
        </header>

        <p className="mb-6 max-w-2xl text-sm leading-6 text-slate-600 sm:mb-8 sm:text-base">
          Kies welk onderdeel van SuriRent je wilt openen.
        </p>

        <section aria-label="SuriRent onderdelen" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {destinations.filter((item) => !item.management || canManage).map(({ id, name, description, path, icon: Icon }) => (
            <button
              key={id}
              type="button"
              data-testid={`launcher-app-${id}`}
              onClick={() => navigate(path)}
              className="group flex min-h-44 flex-col items-start rounded-3xl border border-slate-200 bg-white p-5 text-left shadow-sm transition hover:-translate-y-0.5 hover:border-orange-200 hover:shadow-lg focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-orange-200 sm:p-6"
            >
              <span className="mb-5 flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 text-slate-700 transition group-hover:bg-orange-100 group-hover:text-[#FF5C00]">
                <Icon className="h-6 w-6" aria-hidden="true" />
              </span>
              <span className="flex w-full items-center justify-between gap-3">
                <span className="text-lg font-black">{name}</span>
                <ArrowRight className="h-5 w-5 shrink-0 text-slate-400 transition group-hover:translate-x-1 group-hover:text-[#FF5C00]" aria-hidden="true" />
              </span>
              <span className="mt-2 text-sm leading-5 text-slate-500">{description}</span>
            </button>
          ))}
        </section>
      </div>
    </main>
  );
}
