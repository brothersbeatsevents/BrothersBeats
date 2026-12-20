import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getEventSSR, getSettingsSSR } from '@/lib/server-api';
import { pageMetadata, truncate } from '@/lib/seo';
import { formatEventDate } from '@/lib/format';
import { eventJsonLd, breadcrumbJsonLd, JsonLd } from '@/lib/json-ld';
import EventHero from '@/components/ui/EventHero';
import EventTerms from '@/components/ui/EventTerms';
import EventDetailTiers from './EventDetailTiers';
import SponsorGrid from '@/components/ui/SponsorGrid';

interface Props {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const event = await getEventSSR(slug);
  if (!event) return { title: 'Event not found', robots: { index: false, follow: false } };

  const when = formatEventDate(event.startDateTime, event.timezone);
  const where = [event.venueName, event.city].filter(Boolean).join(', ');
  const description =
    truncate(event.seoDescription) ||
    truncate(`${event.shortDescription} ${when}${where ? ` · ${where}` : ''}.`) ||
    undefined;

  return pageMetadata({
    title: event.seoTitle || (event.isPast ? event.title : `${event.title} — Tickets, ${event.city || 'Dublin'}`),
    description: description || '',
    path: `/events/${slug}`,
    image: event.socialImageUrl || event.heroImageUrl,
    imageAlt: event.title,
  });
}

export default async function EventDetailPage({ params }: Props) {
  const { slug } = await params;
  const event = await getEventSSR(slug);
  const settings = await getSettingsSSR();
  if (!event) notFound();

  return (
    <div className="pb-16">
      <JsonLd data={eventJsonLd(event)} />
      <JsonLd
        data={breadcrumbJsonLd([
          { name: 'Home', url: '/' },
          { name: 'Events', url: '/events' },
          { name: event.title, url: `/events/${slug}` },
        ])}
      />

      <div className="max-w-5xl mx-auto px-4 sm:px-6 pt-4">
        <Link href="/events" className="text-sm text-bb-text-secondary hover:text-bb-gold">
          &larr; Back to events
        </Link>
      </div>

      <EventHero
        event={{
          ...event,
          heroImagePosition: settings?.heroImagePosition,
          heroImageZoom: settings?.heroImageZoom,
        }}
      />

      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_22rem] gap-6 lg:gap-8">
        <div className="min-w-0 space-y-6">
          <div>
            <h2 className="font-display font-bold text-xl text-bb-text mb-3">About this event</h2>
            <p className="text-bb-text-secondary whitespace-pre-line">{event.longDescription}</p>
          </div>
          {event.refundPolicy && (
            <div>
              <h2 className="font-display font-bold text-lg text-bb-text mb-2">Refund policy</h2>
              <p className="text-sm text-bb-text-secondary whitespace-pre-line">{event.refundPolicy}</p>
            </div>
          )}
          <EventTerms terms={event.termsAndConditions} />
          {event.sponsors?.length > 0 && (
            <div>
              <h2 className="font-display font-bold text-lg text-bb-text mb-3">Event sponsors</h2>
              <SponsorGrid sponsors={event.sponsors} />
            </div>
          )}
        </div>

        <div>
          <EventDetailTiers event={event} />
        </div>
      </div>
    </div>
  );
}
