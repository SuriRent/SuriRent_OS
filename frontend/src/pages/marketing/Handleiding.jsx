import { ArrowRight, BookOpen, CircleHelp, Clock3, Play, Sparkles, Youtube } from 'lucide-react';
import { EditableLink, EditableText, getPath, useEditable } from '../../lib/landing-editable';

const LESSONS = [
  { id: 'starten', category: 'Aan de slag', title: 'Starten met SuriRent', description: 'Ontdek hoe je begint en je beheeromgeving inricht.' },
  { id: 'locaties', category: 'Eerste inrichting', title: 'Locaties en appartementen', description: 'Leer hoe je locaties en verhuureenheden toevoegt.' },
  { id: 'huurders', category: 'Eerste inrichting', title: 'Huurders toevoegen', description: 'Bekijk hoe je een huurder toevoegt en aan een appartement koppelt.' },
  { id: 'facturen', category: 'Dagelijks beheer', title: 'Facturen en betalingen', description: 'Ontdek hoe je facturen en betalingen terugvindt en beheert.' },
  { id: 'kiosk', category: 'Dagelijks beheer', title: 'Werken met de kiosk', description: 'Bekijk hoe medewerkers de kiosk gebruiken voor dagelijkse werkzaamheden.' },
  { id: 'huurdersportaal', category: 'Voor huurders', title: 'Het huurdersportaal', description: 'Ontdek wat huurders in hun eigen portaal kunnen bekijken en doen.' },
];

function youtubeVideoId(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    let id;
    if (host === 'youtu.be') {
      id = url.pathname.split('/')[1];
    } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com'].includes(host)) {
      const parts = url.pathname.split('/');
      id = url.pathname === '/watch' ? url.searchParams.get('v') : (['embed', 'shorts'].includes(parts[1]) ? parts[2] : null);
    }
    return /^[a-zA-Z0-9_-]{11}$/.test(id || '') ? id : null;
  } catch {
    return null;
  }
}

function LessonCard({ lesson, index }) {
  const { content, editMode } = useEditable();
  const base = `marketing.video_manual.lessons.${lesson.id}`;
  const videoUrl = getPath(content, `${base}.youtube_url`, '');
  const videoId = youtubeVideoId(videoUrl);
  const title = getPath(content, `${base}.title`, lesson.title);

  return (
    <article className="flex min-w-0 flex-col overflow-hidden rounded-[24px] border border-slate-200 bg-white shadow-[0_12px_36px_rgba(11,27,63,0.06)]">
      <div className="relative aspect-video overflow-hidden bg-[#101E3C]">
        {videoId ? (
          <iframe
            className="h-full w-full"
            src={`https://www.youtube-nocookie.com/embed/${videoId}`}
            title={`Video: ${title}`}
            loading="lazy"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center bg-gradient-to-br from-[#172D52] via-[#101E3C] to-[#0A142A] text-white">
            <span className="absolute left-5 top-5 rounded-full border border-white/15 bg-white/10 px-3 py-1 text-[10px] font-bold uppercase tracking-[0.14em] text-white/80">
              Video {String(index + 1).padStart(2, '0')}
            </span>
            <span className="flex h-14 w-14 items-center justify-center rounded-full border border-white/20 bg-white/10">
              <Play aria-hidden="true" className="ml-1 h-6 w-6 text-white/70" fill="currentColor" />
            </span>
            <span className="mt-4 text-sm font-bold text-white/80">Video volgt binnenkort</span>
          </div>
        )}
      </div>
      <div className="flex flex-1 flex-col p-5 sm:p-6">
        <div className="flex items-center justify-between gap-3">
          <EditableText path={`${base}.category`} fallback={lesson.category} as="p" label={`Videogids · ${lesson.title} categorie`}
            className="text-[11px] font-black uppercase tracking-[0.14em] text-[#D95000]" />
          <span className="text-xs font-black text-slate-300">{String(index + 1).padStart(2, '0')}</span>
        </div>
        <EditableText path={`${base}.title`} fallback={lesson.title} as="h3" label={`Videogids · ${lesson.title} titel`}
          className="mt-3 text-xl font-black tracking-tight text-[#0B1B3F]" />
        <EditableText path={`${base}.description`} fallback={lesson.description} as="p" multiline label={`Videogids · ${lesson.title} beschrijving`}
          className="mt-2 text-sm leading-6 text-slate-600" />
        <div className="mt-auto pt-5">
          {videoId ? (
            <EditableLink path={`${base}.youtube_url`} href={`https://www.youtube.com/watch?v=${videoId}`} target="_blank" rel="noopener noreferrer"
              label={`Videogids · ${lesson.title} YouTube-link`} className="inline-flex items-center gap-2 text-sm font-bold text-[#D95000] hover:underline">
              Bekijk op YouTube <ArrowRight aria-hidden="true" className="h-4 w-4" />
            </EditableLink>
          ) : (
            <span className="inline-flex items-center gap-2 text-sm font-semibold text-slate-500">
              <Clock3 aria-hidden="true" className="h-4 w-4" /> Binnenkort beschikbaar
            </span>
          )}
          {editMode && !videoId && (
            <div className="mt-3">
              <EditableLink path={`${base}.youtube_url`} href="" label={`Videogids · ${lesson.title} YouTube-link`}
                className="text-sm font-bold text-[#D95000] underline" onClick={(event) => event.preventDefault()}>
                {videoUrl ? 'Ongeldige YouTube-link wijzigen' : 'YouTube-link toevoegen'}
              </EditableLink>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

export default function Handleiding() {
  const { content } = useEditable();
  const hasVideos = LESSONS.some((lesson) => youtubeVideoId(getPath(content, `marketing.video_manual.lessons.${lesson.id}.youtube_url`, '')));

  return (
    <main className="bg-[#F8F9FC] text-[#0B1B3F]" data-testid="manual-page">
      <section className="relative overflow-hidden bg-[#FFFAF6]">
        <div aria-hidden="true" className="pointer-events-none absolute -right-24 -top-40 h-[540px] w-[540px] rounded-full bg-orange-200/30 blur-3xl" />
        <div aria-hidden="true" className="pointer-events-none absolute -bottom-48 left-1/3 h-80 w-80 rounded-full bg-orange-100/70 blur-3xl" />
        <div className="relative mx-auto grid max-w-[1280px] gap-12 px-5 pb-16 pt-14 sm:px-8 sm:pb-20 sm:pt-20 md:grid-cols-[1fr_0.92fr] md:items-center md:gap-10 lg:gap-16 lg:px-10 lg:py-24">
          <div className="relative z-10">
            <p className="inline-flex items-center gap-2 rounded-full border border-orange-200/80 bg-white/80 px-4 py-2 text-[11px] font-black uppercase tracking-[0.16em] text-[#D95000] shadow-sm">
              <BookOpen aria-hidden="true" className="h-4 w-4" />
              <EditableText path="marketing.video_manual.hero.eyebrow" fallback="SuriRent videogids" as="span" label="Videogids · Label" />
            </p>
            <h1 className="mt-7 max-w-xl text-[2.65rem] font-black leading-[1.04] tracking-[-0.05em] sm:text-5xl lg:text-[4.25rem]">
              <EditableText path="marketing.video_manual.hero.title" fallback="Leer SuriRent kennen." as="span" label="Videogids · Titel" />
              <EditableText path="marketing.video_manual.hero.accent" fallback="Stap voor stap." as="span" label="Videogids · Titelaccent" className="mt-1 block text-[#F26516]" />
            </h1>
            <EditableText path="marketing.video_manual.hero.description"
              fallback={hasVideos
                ? 'Van de eerste inrichting tot je dagelijkse beheer: ontdek uitlegvideo’s die je op weg helpen.'
                : 'Van de eerste inrichting tot je dagelijkse beheer: binnenkort vind je hier korte uitlegvideo’s die je op weg helpen.'}
              as="p" multiline label="Videogids · Introductie" className="mt-6 max-w-lg text-base leading-7 text-slate-600 sm:text-lg sm:leading-8" />
            <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-4">
              <a href="#videos" className="inline-flex h-12 items-center gap-3 rounded-xl bg-[#FF5C00] px-5 text-sm font-black text-white shadow-[0_8px_24px_rgba(255,92,0,0.22)] transition hover:bg-[#E65300]">
                Bekijk de onderwerpen <ArrowRight aria-hidden="true" className="h-4 w-4" />
              </a>
              <span className="inline-flex items-center gap-2 text-sm font-semibold text-slate-600">
                <Sparkles aria-hidden="true" className="h-4 w-4 text-[#F26516]" /> In jouw eigen tempo
              </span>
            </div>
          </div>

          <div className="relative mx-auto w-full max-w-[520px]">
            <div aria-hidden="true" className="absolute -inset-4 rounded-[40px] border border-orange-200/70 sm:-inset-6 sm:rotate-3" />
            <div className="relative overflow-hidden rounded-[28px] bg-[#0B1B3F] p-4 text-white shadow-[0_28px_70px_rgba(11,27,63,0.2)] sm:p-6">
              <div className="flex items-center justify-between gap-3 px-1 pb-4">
                <div className="flex items-center gap-3">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#FF5C00]"><Youtube aria-hidden="true" className="h-5 w-5" /></span>
                  <div>
                    <p className="text-sm font-black">SuriRent videogids</p>
                    <p className="mt-0.5 text-xs text-slate-300">Leer de software kennen</p>
                  </div>
                </div>
                <span className="rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-[10px] font-bold text-white/80">STAP VOOR STAP</span>
              </div>
              <div className="overflow-hidden rounded-2xl bg-white p-2 shadow-lg">
                <div className="flex items-center gap-1.5 px-2 pb-2 pt-1" aria-hidden="true">
                  <span className="h-2 w-2 rounded-full bg-orange-400" />
                  <span className="h-2 w-2 rounded-full bg-orange-200" />
                  <span className="h-2 w-2 rounded-full bg-slate-200" />
                  <span className="ml-auto text-[9px] font-bold uppercase tracking-wider text-slate-400">Demo-overzicht</span>
                </div>
                <img src="/marketing/beheer-actueel-overzicht.png" alt="Voorbeeld van het SuriRent-beheeroverzicht met fictieve huurders" className="aspect-[16/10] w-full rounded-lg object-cover object-top" />
              </div>
              <div className="flex items-center justify-between gap-4 px-1 pt-5">
                <div>
                  <p className="text-sm font-black">Ontdek wat je kunt doen</p>
                  <p className="mt-1 text-xs leading-5 text-slate-300">{hasVideos ? 'Bekijk de beschikbare uitleg hieronder.' : 'De uitlegvideo’s volgen binnenkort.'}</p>
                </div>
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-white/15 bg-white/10">
                  <BookOpen aria-hidden="true" className="h-4 w-4 text-orange-300" />
                </span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section id="videos" className="mx-auto max-w-[1280px] scroll-mt-24 px-5 py-16 sm:px-8 sm:py-20 lg:px-10">
        <div className="mb-9 max-w-2xl">
          <p className="text-xs font-black uppercase tracking-[0.16em] text-[#D95000]">De videogids</p>
          <h2 className="mt-3 text-3xl font-black tracking-tight sm:text-4xl">Kies een onderwerp.</h2>
          <p className="mt-3 text-base leading-7 text-slate-600">{hasVideos
            ? 'Bekijk de beschikbare video’s. Nieuwe uitleg verschijnt hier zodra deze klaar is.'
            : 'De video’s verschijnen hier zodra ze beschikbaar zijn. Elke video legt een onderdeel van SuriRent stap voor stap uit.'}</p>
        </div>
        <div className="grid gap-5 md:grid-cols-2 lg:grid-cols-3">
          {LESSONS.map((lesson, index) => <LessonCard key={lesson.id} lesson={lesson} index={index} />)}
        </div>
        <div className="mt-12 flex flex-col gap-5 rounded-[24px] bg-[#0B1B3F] p-7 text-white sm:flex-row sm:items-center sm:justify-between sm:p-9">
          <div>
            <p className="inline-flex items-center gap-2 text-xs font-black uppercase tracking-[0.15em] text-orange-300"><CircleHelp aria-hidden="true" className="h-4 w-4" /> Hulp nodig?</p>
            <h2 className="mt-2 text-2xl font-black">We helpen je graag verder.</h2>
            <p className="mt-2 max-w-xl text-sm leading-6 text-slate-300">Heb je nu al een vraag over SuriRent? Neem gerust contact met ons op.</p>
          </div>
          <a href="/contact" className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-xl bg-white px-5 text-sm font-black text-[#0B1B3F] transition hover:bg-orange-50">
            Contact opnemen <ArrowRight aria-hidden="true" className="h-4 w-4" />
          </a>
        </div>
      </section>
    </main>
  );
}
