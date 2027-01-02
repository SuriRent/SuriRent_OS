import { useState } from 'react';
import { ArrowLeft, ChevronRight, LayoutGrid, Search, Wallet, Zap } from 'lucide-react';

const GROUPS = [
  {
    id: 'quick',
    title: 'Snelle acties',
    description: 'Dagelijkse handelingen',
    Icon: Zap,
    keys: ['maintenance', 'nfc', 'stroom', 'customer-display'],
  },
  {
    id: 'management',
    title: 'Beheer',
    description: 'Huurders, appartementen en beheer',
    Icon: LayoutGrid,
    keys: ['admin:huurders', 'admin:appartementen', 'admin:huurders-archief', 'admin:werknemers', 'admin:sms', 'admin:stroom'],
  },
  {
    id: 'finance',
    title: 'Financieel',
    description: 'Betalingen en bedrijfsadministratie',
    Icon: Wallet,
    keys: ['admin:facturen', 'admin:betalingen', 'admin:bankreconciliatie', 'admin:regelingen',
      'admin:borg', 'kasgeld', 'utility-orders', 'invoice', 'payments'],
  },
];

const LABELS = {
  stroom: 'Stroomoverzicht',
  'admin:stroom': 'Stroombeheer',
  'admin:onderhoud': 'Onderhoud beheren',
};

export default function KioskActionGroups({ tiles, adminTiles, onPick, selectedId, onSelectCategory, centralFinanceHub = false }) {
  const [query, setQuery] = useState('');
  const term = query.trim().toLocaleLowerCase('nl');
  const available = [...tiles, ...adminTiles];
  const groups = GROUPS.filter((group) => !(centralFinanceHub && group.id === 'finance')).map((group) => ({
    ...group,
    tiles: group.keys.map((key) => available.find((tile) => tile.key === key))
      .filter(Boolean),
  })).filter((group) => group.tiles.length);
  const selected = groups.find((group) => group.id === selectedId);
  const results = term ? groups.map((group) => ({
    ...group,
    tiles: group.tiles.filter((tile) => `${tile.label} ${LABELS[tile.key] || ''}`.toLocaleLowerCase('nl').includes(term)),
  })).filter((group) => group.tiles.length) : selected ? [selected] : [];
  const overviewTileIds = centralFinanceHub ? [] : ['admin:huurders', 'admin:facturen'];
  const overviewTiles = overviewTileIds
    .map((key) => adminTiles.find((tile) => tile.key === key)).filter(Boolean);

  return (
    <div data-testid="kiosk-new-action-groups">
      <p className="mb-3 text-sm text-slate-500">Kies een categorie of zoek direct naar een actie.</p>
      <label className="mb-4 flex h-11 items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 text-slate-500">
        <Search className="h-5 w-5 shrink-0" />
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
          aria-label="Zoek een actie" placeholder="Zoek een actie..."
          className="min-w-0 flex-1 bg-transparent text-sm text-slate-900 outline-none" />
      </label>
      {selected && !term && (
        <button type="button" onClick={() => onSelectCategory(null)} data-testid="kiosk-categories-back"
          className="mb-4 inline-flex min-h-11 items-center gap-2 rounded-xl bg-slate-100 px-4 text-sm font-bold text-slate-700">
          <ArrowLeft className="h-4 w-4" /> Alle categorieën
        </button>
      )}
      {!term && !selected && groups.length > 0 && (
        <>
        {overviewTiles.length > 0 && <section aria-label="Veelgebruikte overzichten" className="mb-4">
          <h3 className="mb-2 text-sm font-bold text-slate-700">Veelgebruikte overzichten</h3>
          <div className="flex flex-wrap gap-2">
            {overviewTiles.map((tile) => <button key={tile.key} type="button" onClick={() => onPick(tile.key)}
              data-testid={`kiosk-overview-${tile.key.replace(':', '-')}`}
              className="min-h-11 rounded-xl border border-slate-200 bg-white px-4 text-sm font-bold text-slate-900 hover:bg-orange-50">
              {tile.label} bekijken
            </button>)}
          </div>
        </section>}
        <div className="grid gap-3 md:grid-cols-3">
          {groups.map(({ id, title, description, Icon, tiles: groupTiles }) => (
            <button key={id} type="button" onClick={() => onSelectCategory(id)}
              data-testid={`kiosk-category-${id}`}
              className="flex min-h-[112px] items-center gap-3 rounded-2xl border border-slate-200 bg-white p-4 text-left shadow-sm hover:border-orange-300 hover:bg-orange-50 active:scale-[0.99]">
              <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-[#FF5C00]">
                <Icon className="h-6 w-6" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-black text-slate-900">{title}</span>
                <span className="mt-1 block text-sm text-slate-500">{description}</span>
                <span className="mt-1 block text-xs font-bold text-slate-400">{groupTiles.length} acties</span>
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 text-[#FF5C00]" />
            </button>
          ))}
        </div>
        </>
      )}
      {(groups.length === 0 || (term && results.length === 0)) ? (
        <p role="status" className="py-8 text-center text-sm text-slate-500">Geen acties gevonden.</p>
      ) : results.map((group) => (
        <section key={group.title} aria-label={group.title} className="mb-4 rounded-2xl bg-slate-50 p-3">
          <h3 className="font-black text-slate-900">{group.title}</h3>
          <p className="mb-3 text-sm text-slate-500">{group.description}</p>
          <div className="kiosk-action-grid grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-4">
            {group.tiles.map((tile) => (
              <button key={tile.key} type="button" onClick={() => onPick(tile.key)}
                data-testid={`kiosk-new-tile-${tile.key.replace(':', '-')}`}
                className="kiosk-action-tile flex min-h-[72px] items-center gap-2 rounded-xl border border-slate-200 bg-white p-2 text-left hover:border-orange-300 hover:bg-orange-50">
                <span className="kiosk-action-icon flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-[#FF5C00]">
                  <tile.Icon className="h-6 w-6" />
                </span>
                <span className="kiosk-action-label text-sm font-bold leading-tight text-slate-900">{LABELS[tile.key] || tile.label}</span>
              </button>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
