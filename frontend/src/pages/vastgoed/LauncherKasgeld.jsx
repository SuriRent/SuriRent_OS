import KasgeldManager from './admin/Kasgeld';

export default function LauncherKasgeld() {
  return (
    <main className="min-h-screen bg-slate-50 p-4 text-slate-900 sm:p-8">
      <div className="mx-auto max-w-6xl">
        <KasgeldManager />
      </div>
    </main>
  );
}
