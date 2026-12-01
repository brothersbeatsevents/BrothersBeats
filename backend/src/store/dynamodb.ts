// ──────────────────────────────────────────
// DynamoDB Data Store
// Single-table design: PK = ENTITY#<type>, SK = <id>
// GSI1: slug lookups (GSI1PK = ENTITY#<type>, GSI1SK = <slug>)
// GSI2: relationship queries (GSI2PK = <parent_type>#<parent_id>, GSI2SK = <created_at>)
// ──────────────────────────────────────────

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import type { BookingEntity, TicketSelection } from '../types';

const TABLE_NAME = process.env.DYNAMODB_TABLE || 'brothers-beats-dev';

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'eu-west-1',
  ...(process.env.DYNAMODB_ENDPOINT && {
    endpoint: process.env.DYNAMODB_ENDPOINT,
  }),
});

const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: { removeUndefinedValues: true },
});

// ── Entity type → DynamoDB key mappings ──
export type EntityType =
  | 'USER'
  | 'EVENT'
  | 'TICKET_TIER'
  | 'BOOKING'
  | 'BOOKING_ACCESS_TOKEN'
  | 'TICKET'
  | 'REFUND'
  | 'SUBSCRIBER'
  | 'CAMPAIGN'
  | 'WEBHOOK_EVENT'
  | 'EMAIL_MESSAGE'
  | 'MEDIA_ASSET'
  | 'AUDIT_LOG'
  | 'EMAIL_SUPPRESSION'
  | 'ORG_SETTINGS'
  | 'GALLERY_MEDIA'
  | 'EVENT_SERVICE_ENQUIRY'
  | 'SPONSOR'
  | 'DISCOUNT_CODE';

// Fields that hold a slug for GSI1 (or another unique lookup key reused as "slug")
const SLUG_ENTITIES = new Set<EntityType>(['USER', 'EVENT']);

// Relationship fields for GSI2
function getGSI2Keys(
  entityType: EntityType,
  item: Record<string, unknown>,
): { GSI2PK?: string; GSI2SK?: string } {
  switch (entityType) {
    case 'TICKET_TIER':
      if (item.eventId)
        return {
          GSI2PK: `EVENT#${item.eventId}`,
          GSI2SK: `TIER#${item.sortOrder ?? 0}#${item.id}`,
        };
      return {};
    case 'BOOKING':
      if (item.eventId)
        return {
          GSI2PK: `EVENT#${item.eventId}`,
          GSI2SK: `BOOKING#${item.created_at}`,
        };
      return {};
    case 'TICKET':
      if (item.bookingId)
        return {
          GSI2PK: `BOOKING#${item.bookingId}`,
          GSI2SK: `TICKET#${item.created_at}`,
        };
      return {};
    case 'REFUND':
      if (item.bookingId)
        return {
          GSI2PK: `BOOKING#${item.bookingId}`,
          GSI2SK: `REFUND#${item.requestedAt}`,
        };
      return {};
    case 'GALLERY_MEDIA':
      if (item.eventId)
        return {
          GSI2PK: `EVENT#${item.eventId}`,
          GSI2SK: `GALLERY#${item.created_at}`,
        };
      return {};
    case 'SPONSOR':
      if (item.eventId)
        return {
          GSI2PK: `EVENT#${item.eventId}`,
          GSI2SK: `SPONSOR#${item.sortOrder ?? 0}#${item.id}`,
        };
      return {};
    default:
      return {};
  }
}

// ── Core CRUD operations ──

/** Atomically claim a unique ID, including when multiple admins create a code. */
export async function putItemIfAbsent(entityType: EntityType, item: Record<string, unknown>): Promise<boolean> {
  try {
    await docClient.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: { ...item, PK: `ENTITY#${entityType}`, SK: item.id, entityType },
      ConditionExpression: 'attribute_not_exists(PK)',
    }));
    return true;
  } catch (err: any) {
    if (err.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

export async function putItem(
  entityType: EntityType,
  item: Record<string, unknown>,
): Promise<void> {
  const id = item.id as string;
  const slug = (item as any).slug as string | undefined;
  const gsi2 = getGSI2Keys(entityType, item);

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `ENTITY#${entityType}`,
        SK: id,
        ...(slug && SLUG_ENTITIES.has(entityType)
          ? { GSI1PK: `ENTITY#${entityType}`, GSI1SK: slug }
          : {}),
        ...gsi2,
        entityType,
        ...item,
      },
    }),
  );
}

export async function deleteItem(
  entityType: EntityType,
  id: string,
): Promise<void> {
  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: { PK: `ENTITY#${entityType}`, SK: id },
    }),
  );
}

export async function getItem(
  entityType: EntityType,
  id: string,
): Promise<Record<string, unknown> | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `ENTITY#${entityType}`, SK: id },
      // Checkout must observe a code that an admin has just disabled.
      ConsistentRead: entityType === 'DISCOUNT_CODE',
    }),
  );
  return result.Item ? stripDynamoKeys(result.Item) : null;
}

export async function getAll(
  entityType: EntityType,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': `ENTITY#${entityType}` },
        ...(lastKey && { ExclusiveStartKey: lastKey }),
      }),
    );
    if (result.Items) items.push(...result.Items.map(stripDynamoKeys));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

export async function findBySlug(
  entityType: EntityType,
  slug: string,
): Promise<Record<string, unknown> | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK = :sk',
      ExpressionAttributeValues: {
        ':pk': `ENTITY#${entityType}`,
        ':sk': slug,
      },
      Limit: 1,
    }),
  );
  return result.Items?.[0] ? stripDynamoKeys(result.Items[0]) : null;
}

export async function findByField(
  entityType: EntityType,
  field: string,
  value: unknown,
): Promise<Record<string, unknown> | undefined> {
  // For slug lookups, use GSI1
  if (field === 'slug' && SLUG_ENTITIES.has(entityType)) {
    return (await findBySlug(entityType, value as string)) ?? undefined;
  }
  // For email on USER, use GSI1 with email as slug alternative —
  // or fall back to scan+filter for other fields
  const items = await filterByField(entityType, field, value);
  return items[0];
}

export async function filterByField(
  entityType: EntityType,
  field: string,
  value: unknown,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk',
        FilterExpression: `#field = :val`,
        ExpressionAttributeNames: { '#field': field },
        ExpressionAttributeValues: {
          ':pk': `ENTITY#${entityType}`,
          ':val': value,
        },
        ...(lastKey && { ExclusiveStartKey: lastKey }),
      }),
    );
    if (result.Items) items.push(...result.Items.map(stripDynamoKeys));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

export async function queryByGSI2(
  gsi2pk: string,
  skPrefix?: string,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'GSI2',
        KeyConditionExpression: skPrefix
          ? 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)'
          : 'GSI2PK = :pk',
        ExpressionAttributeValues: {
          ':pk': gsi2pk,
          ...(skPrefix && { ':sk': skPrefix }),
        },
        ...(lastKey && { ExclusiveStartKey: lastKey }),
      }),
    );
    if (result.Items) items.push(...result.Items.map(stripDynamoKeys));
    lastKey = result.LastEvaluatedKey;
  } while (lastKey);

  return items;
}

// ── Strip DynamoDB internal keys from returned items ──
function stripDynamoKeys(
  item: Record<string, unknown>,
): Record<string, unknown> {
  const { PK, SK, GSI1PK, GSI1SK, GSI2PK, GSI2SK, entityType, ...rest } = item;
  return rest;
}

// ── Atomic DynamoDB-backed rate limit counter (HIGH-6) ──
// Uses a fixed time-window key so counts auto-expire via DynamoDB TTL.
export async function atomicRateLimitIncrement(
  key: string,
  windowMs: number,
): Promise<number> {
  const windowKey = Math.floor(Date.now() / windowMs);
  const sk = `${key}#${windowKey}`;
  const ttlEpoch = Math.floor((Date.now() + windowMs * 2) / 1000);

  const result = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: 'RATELIMIT', SK: sk },
      UpdateExpression: 'ADD #cnt :one SET #ttl = :ttl',
      ExpressionAttributeNames: { '#cnt': 'count', '#ttl': 'ttl' },
      ExpressionAttributeValues: { ':one': 1, ':ttl': ttlEpoch },
      ReturnValues: 'ALL_NEW',
    }),
  );

  return (result.Attributes?.count as number) || 1;
}

// ── Atomic inventory reservation/sale guards (HIGH-3) ──
function buildExpireTransaction(
  booking: BookingEntity,
  items: TicketSelection[],
  now: string,
  includeAllocated: boolean,
) {
  return [
    {
      Update: {
        TableName: TABLE_NAME,
        Key: { PK: 'ENTITY#BOOKING', SK: booking.id },
        UpdateExpression: 'SET bookingStatus = :expired, updated_at = :now',
        ConditionExpression: 'bookingStatus = :pending',
        ExpressionAttributeValues: {
          ':expired': 'EXPIRED',
          ':pending': 'RESERVED_PENDING_PAYMENT',
          ':now': now,
        },
      },
    },
    {
      Update: {
        TableName: TABLE_NAME,
        Key: { PK: 'ENTITY#EVENT', SK: booking.eventId },
        UpdateExpression: includeAllocated
          ? 'SET totalTicketsReserved = totalTicketsReserved - :qty, totalTicketsAllocated = totalTicketsAllocated - :qty, updated_at = :now'
          : 'SET totalTicketsReserved = totalTicketsReserved - :qty, updated_at = :now',
        ConditionExpression: includeAllocated
          ? 'totalTicketsReserved >= :qty AND totalTicketsAllocated >= :qty'
          : 'totalTicketsReserved >= :qty',
        ExpressionAttributeValues: { ':qty': booking.quantity, ':now': now },
      },
    },
    ...items.map((item) => ({
      Update: {
        TableName: TABLE_NAME,
        Key: { PK: 'ENTITY#TICKET_TIER', SK: item.ticketTierId },
        UpdateExpression: includeAllocated
          ? 'SET quantityReserved = quantityReserved - :qty, quantityAllocated = quantityAllocated - :qty, updated_at = :now'
          : 'SET quantityReserved = quantityReserved - :qty, updated_at = :now',
        ConditionExpression: includeAllocated
          ? 'quantityReserved >= :qty AND quantityAllocated >= :qty'
          : 'quantityReserved >= :qty',
        ExpressionAttributeValues: { ':qty': item.quantity, ':now': now },
      },
    })),
  ];
}

export async function expireBookingReservation(
  booking: BookingEntity,
  items: TicketSelection[],
): Promise<boolean> {
  const now = new Date().toISOString();
  try {
    await docClient.send(
      new TransactWriteCommand({
        TransactItems: buildExpireTransaction(booking, items, now, true),
      }),
    );
    return true;
  } catch (error: any) {
    if (error.name === 'TransactionCanceledException') {
      if (error.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed') {
        return false;
      }
      // Fallback for pre-existing legacy items that do not yet have *Allocated attributes.
      try {
        await docClient.send(
          new TransactWriteCommand({
            TransactItems: buildExpireTransaction(booking, items, now, false),
          }),
        );
        return true;
      } catch (legacyError: any) {
        if (
          legacyError.name === 'TransactionCanceledException' &&
          legacyError.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed'
        ) {
          return false;
        }
        throw legacyError;
      }
    }
    throw error;
  }
}

// Throws ConditionalCheckError if the operation would exceed capacity.
export class ConditionalCheckError extends Error {
  constructor() {
    super('ConditionalCheckFailed');
    this.name = 'ConditionalCheckError';
  }
}

async function reserveAtomicCounter(params: {
  pk: string;
  sk: string;
  soldField: string;
  reservedField: string;
  allocatedField: string;
  qty: number;
  capacity: number;
}): Promise<void> {
  const { pk, sk, soldField, reservedField, allocatedField, qty, capacity } = params;
  if (qty <= 0 || qty > capacity) {
    throw new ConditionalCheckError();
  }
  const maxExisting = capacity - qty;

  const attemptFastReserve = async () => {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pk, SK: sk },
        UpdateExpression: `ADD ${reservedField} :qty, ${allocatedField} :qty SET updated_at = :now`,
        ConditionExpression:
          `(attribute_exists(${allocatedField}) AND ${allocatedField} <= :maxExisting) OR ` +
          `(attribute_not_exists(${allocatedField}) AND ` +
          `(attribute_not_exists(${soldField}) OR ${soldField} = :zero) AND ` +
          `(attribute_not_exists(${reservedField}) OR ${reservedField} = :zero))`,
        ExpressionAttributeValues: {
          ':qty': qty,
          ':maxExisting': maxExisting,
          ':zero': 0,
          ':now': new Date().toISOString(),
        },
      }),
    );
  };

  try {
    await attemptFastReserve();
    return;
  } catch (e: any) {
    if (e.name !== 'ConditionalCheckFailedException') throw e;
  }

  // Handle legacy items that already have sold/reserved counts but lack the atomic allocated counter.
  const current = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: pk, SK: sk },
    }),
  );
  const item = current.Item;
  if (!item || item[allocatedField] !== undefined) {
    throw new ConditionalCheckError();
  }

  const sold = Number(item[soldField] ?? 0);
  const reserved = Number(item[reservedField] ?? 0);
  if (sold + reserved + qty > capacity) {
    throw new ConditionalCheckError();
  }

  const soldCond =
    item[soldField] === undefined
      ? `attribute_not_exists(${soldField})`
      : `${soldField} = :sold`;
  const reservedCond =
    item[reservedField] === undefined
      ? `attribute_not_exists(${reservedField})`
      : `${reservedField} = :reserved`;
  const exprValues: Record<string, unknown> = {
    ':newAllocated': sold + reserved + qty,
    ':newReserved': reserved + qty,
    ':now': new Date().toISOString(),
  };
  if (item[soldField] !== undefined) exprValues[':sold'] = sold;
  if (item[reservedField] !== undefined) exprValues[':reserved'] = reserved;

  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pk, SK: sk },
        UpdateExpression: `SET ${allocatedField} = :newAllocated, ${reservedField} = :newReserved, updated_at = :now`,
        ConditionExpression: `attribute_not_exists(${allocatedField}) AND ${soldCond} AND ${reservedCond}`,
        ExpressionAttributeValues: exprValues,
      }),
    );
  } catch (e: any) {
    if (e.name !== 'ConditionalCheckFailedException') throw e;
    // A concurrent request may have just bootstrapped allocatedField — retry once on the atomic fast path.
    try {
      await attemptFastReserve();
    } catch (retryErr: any) {
      if (retryErr.name === 'ConditionalCheckFailedException') {
        throw new ConditionalCheckError();
      }
      throw retryErr;
    }
  }
}

async function decrementInventoryAndAllocated(params: {
  pk: string;
  sk: string;
  primaryField: string;
  allocatedField: string;
  qty: number;
}): Promise<void> {
  const { pk, sk, primaryField, allocatedField, qty } = params;
  const now = new Date().toISOString();
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pk, SK: sk },
        UpdateExpression: `ADD ${primaryField} :negQty, ${allocatedField} :negQty SET updated_at = :now`,
        ConditionExpression: `attribute_exists(${allocatedField}) AND ${allocatedField} >= :qty`,
        ExpressionAttributeValues: {
          ':negQty': -qty,
          ':qty': qty,
          ':now': now,
        },
      }),
    );
  } catch (e: any) {
    if (e.name !== 'ConditionalCheckFailedException') throw e;
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: pk, SK: sk },
        UpdateExpression: `ADD ${primaryField} :negQty SET updated_at = :now`,
        ExpressionAttributeValues: {
          ':negQty': -qty,
          ':now': now,
        },
      }),
    );
  }
}

// Reserve `qty` units of event inventory atomically using the combined allocated counter
// (totalTicketsSold + totalTicketsReserved) so concurrent checkouts cannot oversell.
export async function reserveEventInventory(
  eventId: string,
  qty: number,
  capacity: number,
): Promise<void> {
  await reserveAtomicCounter({
    pk: 'ENTITY#EVENT',
    sk: eventId,
    soldField: 'totalTicketsSold',
    reservedField: 'totalTicketsReserved',
    allocatedField: 'totalTicketsAllocated',
    qty,
    capacity,
  });
}

export async function releaseEventInventory(
  eventId: string,
  qty: number,
): Promise<void> {
  await decrementInventoryAndAllocated({
    pk: 'ENTITY#EVENT',
    sk: eventId,
    primaryField: 'totalTicketsReserved',
    allocatedField: 'totalTicketsAllocated',
    qty,
  });
}

export async function confirmEventInventory(
  eventId: string,
  qty: number,
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: 'ENTITY#EVENT', SK: eventId },
      UpdateExpression:
        'ADD totalTicketsReserved :negQty, totalTicketsSold :qty SET updated_at = :now',
      ExpressionAttributeValues: {
        ':negQty': -qty,
        ':qty': qty,
        ':now': new Date().toISOString(),
      },
    }),
  );
}

export async function restoreEventInventoryOnRefund(
  eventId: string,
  qty: number,
): Promise<void> {
  await decrementInventoryAndAllocated({
    pk: 'ENTITY#EVENT',
    sk: eventId,
    primaryField: 'totalTicketsSold',
    allocatedField: 'totalTicketsAllocated',
    qty,
  });
}

// Same set of operations scoped to a ticket tier (quantityReserved / quantitySold / quantityAllocated)
export async function reserveTierInventory(
  ticketTierId: string,
  qty: number,
  maxQuantity: number,
): Promise<void> {
  await reserveAtomicCounter({
    pk: 'ENTITY#TICKET_TIER',
    sk: ticketTierId,
    soldField: 'quantitySold',
    reservedField: 'quantityReserved',
    allocatedField: 'quantityAllocated',
    qty,
    capacity: maxQuantity,
  });
}

export async function releaseTierInventory(
  ticketTierId: string,
  qty: number,
): Promise<void> {
  await decrementInventoryAndAllocated({
    pk: 'ENTITY#TICKET_TIER',
    sk: ticketTierId,
    primaryField: 'quantityReserved',
    allocatedField: 'quantityAllocated',
    qty,
  });
}

export async function confirmTierInventory(
  ticketTierId: string,
  qty: number,
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: 'ENTITY#TICKET_TIER', SK: ticketTierId },
      UpdateExpression:
        'ADD quantityReserved :negQty, quantitySold :qty SET updated_at = :now',
      ExpressionAttributeValues: {
        ':negQty': -qty,
        ':qty': qty,
        ':now': new Date().toISOString(),
      },
    }),
  );
}

export async function restoreTierInventoryOnRefund(
  ticketTierId: string,
  qty: number,
): Promise<void> {
  await decrementInventoryAndAllocated({
    pk: 'ENTITY#TICKET_TIER',
    sk: ticketTierId,
    primaryField: 'quantitySold',
    allocatedField: 'quantityAllocated',
    qty,
  });
}
