import { BookingLineItem, TicketTierEntity } from '../types';

export function remaining(tier: TicketTierEntity): number {
  return Math.max(0, tier.maxQuantity - tier.quantitySold - tier.quantityReserved);
}

export function activeEarlyBird(tiers: TicketTierEntity[], currency: string, now: number) {
  return tiers.find((tier) => tier.type === 'EARLY_BIRD' && tier.currency === currency &&
    tier.active && Date.parse(tier.salesStartAt) <= now && Date.parse(tier.salesEndAt) >= now &&
    remaining(tier) > 0);
}

/** Inventory and fulfillment use admissions; pricing and Stripe use purchased units. */
export function priceLine(tier: TicketTierEntity, units: number, price = tier.priceAmountMinor, selectedTierId?: string): BookingLineItem {
  const early = tier.type === 'EARLY_BIRD';
  return {
    ticketTierId: tier.id, ticketTierName: tier.name, selectedTierId,
    quantity: units * (tier.peoplePerTicket ?? 1), peoplePerTicket: tier.peoplePerTicket,
    unitPriceAmountMinor: price, subtotalAmountMinor: units * price,
    earlyBirdQuantity: early ? units : 0, earlyBirdUnitPriceAmountMinor: early ? price : 0,
    standardQuantity: early ? 0 : units, standardUnitPriceAmountMinor: early ? 0 : price,
  };
}
