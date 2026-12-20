// ──────────────────────────────────────────
// Public Event Routes
// GET /api/events            — list published events (search/filter)
// GET /api/events/:slug      — event detail + visible ticket tiers
// ──────────────────────────────────────────

import { Router, Response } from 'express';
import { db } from '../store';
import { EventEntity, TicketTierEntity, SponsorEntity } from '../types';
import { toPublicSponsor } from '../services/sponsor-validation';
import { activeEarlyBird, remaining } from '../services/ticket-pricing';

const router = Router();

function availability(event: EventEntity) {
  const available = Math.max(
    0,
    event.capacity - event.totalTicketsSold - event.totalTicketsReserved,
  );
  const percentSold = event.capacity > 0 ? event.totalTicketsSold / event.capacity : 0;
  let badge: string | null = null;
  if (event.status === 'CANCELLED') badge = 'CANCELLED';
  else if (available <= 0) badge = 'SOLD_OUT';
  else if (percentSold >= 0.85) badge = 'SELLING_FAST';
  return { available, badge };
}

function publicEventSummary(event: EventEntity) {
  const { available, badge } = availability(event);
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    category: event.category,
    shortDescription: event.shortDescription,
    status: event.status,
    city: event.city,
    venueName: event.venueName,
    startDateTime: event.startDateTime,
    endDateTime: event.endDateTime,
    timezone: event.timezone,
    heroImageUrl: event.heroImageUrl,
    availableTickets: available,
    badge,
    updatedAt: event.updated_at,
  };
}

// GET /api/events — list published + publicly visible events
router.get('/', async (req, res: Response): Promise<void> => {
  const { category, city, q, sort, past } = req.query as Record<string, string>;
  const now = Date.now();
  const showPast = past === 'true';

  let events = (await db.getAll<EventEntity>('events')).filter(
    (e) => {
      if (
        e.visibility !== 'PUBLIC' ||
        e.status === 'DRAFT' ||
        e.status === 'CANCELLED' ||
        e.status === 'ARCHIVED'
      ) {
        return false;
      }
      const isPast = new Date(e.endDateTime).getTime() < now;
      return showPast ? isPast : !isPast;
    },
  );

  if (category) events = events.filter((e) => e.category === category);
  if (city) events = events.filter((e) => e.city.toLowerCase() === city.toLowerCase());
  if (q) {
    const needle = q.toLowerCase();
    events = events.filter(
      (e) =>
        e.title.toLowerCase().includes(needle) ||
        e.venueName.toLowerCase().includes(needle) ||
        e.city.toLowerCase().includes(needle),
    );
  }

  if (sort === 'recent') {
    events.sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
    );
  } else {
    events.sort(
      (a, b) =>
        new Date(a.startDateTime).getTime() - new Date(b.startDateTime).getTime(),
    );
  }

  res.json({ success: true, data: events.map(publicEventSummary) });
});

// GET /api/events/:slug — event detail (public) + visible active ticket tiers
router.get('/:slug', async (req, res: Response): Promise<void> => {
  const event = await db.findBy<EventEntity>('events', 'slug', req.params.slug);
  if (
    !event ||
    event.visibility === 'PRIVATE' ||
    event.status === 'DRAFT' ||
    event.status === 'ARCHIVED'
  ) {
    res.status(404).json({ success: false, error: 'Event not found' });
    return;
  }

  const { available, badge } = availability(event);

  const allTiers = await db.filterBy<TicketTierEntity>('ticketTiers', 'eventId', event.id);
  const tiers = allTiers
    // Early Bird is never sold directly — its discount is blended automatically
    // into STANDARD ticket pricing (see services/ticket-pricing.ts).
    .filter((t) => t.visible && t.type !== 'EARLY_BIRD')
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((t) => {
      const now = Date.now();
      const early = t.type === 'STANDARD' ? activeEarlyBird(allTiers, t.currency, now) : undefined;
      const stock = remaining(t) + (early ? remaining(early) : 0);
      const onSale =
        t.active &&
        new Date(t.salesStartAt).getTime() <= now &&
        new Date(t.salesEndAt).getTime() >= now;
      return {
        id: t.id,
        type: t.type,
        name: t.name,
        description: t.description,
        priceAmountMinor: t.priceAmountMinor,
        currency: t.currency,
        available: Math.floor(Math.min(available, stock) / (t.peoplePerTicket ?? 1)),
        peoplePerTicket: t.peoplePerTicket,
        minPerOrder: t.minPerOrder,
        maxPerOrder: t.maxPerOrder,
        groupMinSize: t.groupMinSize,
        onSale,
        salesStartAt: t.salesStartAt,
        salesEndAt: t.salesEndAt,
      };
    });

  const sponsors = (await db.filterBy<SponsorEntity>('sponsors', 'eventId', event.id))
    .filter((s) => s.scope === 'EVENT' && s.active)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.created_at.localeCompare(b.created_at))
    .map(toPublicSponsor);

  res.json({
    success: true,
    data: {
      id: event.id,
      slug: event.slug,
      title: event.title,
      category: event.category,
      shortDescription: event.shortDescription,
      longDescription: event.longDescription,
      status: event.status,
      isPast: new Date(event.endDateTime).getTime() < Date.now(),
      venueName: event.venueName,
      venueAddress: event.venueAddress,
      city: event.city,
      countyOrRegion: event.countyOrRegion,
      country: event.country,
      mapUrl: event.mapUrl,
      startDateTime: event.startDateTime,
      endDateTime: event.endDateTime,
      doorsOpenAt: event.doorsOpenAt,
      timezone: event.timezone,
      heroImageUrl: event.heroImageUrl,
      galleryImageUrls: event.galleryImageUrls,
      socialImageUrl: event.socialImageUrl,
      seoTitle: event.seoTitle,
      seoDescription: event.seoDescription,
      refundPolicy: event.refundPolicy,
      termsAndConditions: event.termsAndConditions,
      supportEmail: event.supportEmail,
      collectAttendeeNames: event.collectAttendeeNames,
      collectAttendeeEmails: event.collectAttendeeEmails,
      collectBuyerPhone: event.collectBuyerPhone,
      allowGuestCheckout: event.allowGuestCheckout,
      perOrderLimit: event.perOrderLimit,
      availableTickets: available,
      badge,
      cancellationMessage: undefined,
      ticketTiers: tiers,
      sponsors,
    },
  });
});

export default router;
