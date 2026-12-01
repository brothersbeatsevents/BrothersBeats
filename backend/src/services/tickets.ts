// ──────────────────────────────────────────
// Digital Ticket Generation
// Ticket numbers, signed QR verification hashes, QR images, and ticket PDFs.
// ──────────────────────────────────────────

import crypto from 'crypto';
import QRCode from 'qrcode';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { uploadBuffer } from './s3';
import { TicketEntity, EventEntity } from '../types';

const LOCAL_DEV_FALLBACK_SECRET = 'brothers-beats-local-dev-secret';
const SECRET_CACHE_TTL = 60 * 60 * 1000;

let _cachedSigningSecret: string | null = null;
let _signingSecretExpiry = 0;

function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.USE_DYNAMODB);
}

// Fail fast when running non-Lambda production with no configured secret.
if (
  !process.env.AWS_LAMBDA_FUNCTION_NAME &&
  isProductionRuntime() &&
  (!process.env.TICKET_SIGNING_SECRET ||
    process.env.TICKET_SIGNING_SECRET === LOCAL_DEV_FALLBACK_SECRET)
) {
  throw new Error(
    '[Tickets] TICKET_SIGNING_SECRET must be set to a non-default value in production',
  );
}

/**
 * Loads the ticket HMAC signing secret from AWS SSM Parameter Store (via the
 * Parameters & Secrets Lambda Extension) when running in Lambda, or from
 * TICKET_SIGNING_SECRET env var otherwise.
 */
export async function loadTicketSigningSecret(): Promise<string> {
  if (_cachedSigningSecret && Date.now() < _signingSecretExpiry) {
    return _cachedSigningSecret;
  }

  if (process.env.TICKET_SIGNING_SECRET) {
    if (
      isProductionRuntime() &&
      process.env.TICKET_SIGNING_SECRET === LOCAL_DEV_FALLBACK_SECRET
    ) {
      throw new Error('[Tickets] Default dev signing secret is forbidden in production');
    }
    _cachedSigningSecret = process.env.TICKET_SIGNING_SECRET;
    _signingSecretExpiry = Date.now() + SECRET_CACHE_TTL;
    return _cachedSigningSecret;
  }

  if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
    const isProd = process.env.NODE_ENV === 'production';
    const paramName = encodeURIComponent(
      `/brothers-beats/${isProd ? 'prod' : 'dev'}/ticket-signing-secret`,
    );
    const url = `http://localhost:2773/systemsmanager/parameters/get?name=${paramName}&withDecryption=true`;
    const res = await fetch(url, {
      headers: { 'X-Aws-Parameters-Secrets-Token': process.env.AWS_SESSION_TOKEN || '' },
    });
    if (!res.ok) {
      throw new Error(
        `[Tickets] Failed to fetch ticket signing secret from SSM extension: ${res.status}`,
      );
    }
    const body = (await res.json()) as { Parameter?: { Value?: string } };
    const value = body.Parameter?.Value?.trim();
    if (!value || value === LOCAL_DEV_FALLBACK_SECRET) {
      throw new Error('[Tickets] SSM ticket signing secret is missing or invalid');
    }
    _cachedSigningSecret = value;
    _signingSecretExpiry = Date.now() + SECRET_CACHE_TTL;
    return _cachedSigningSecret;
  }

  if (isProductionRuntime()) {
    throw new Error('[Tickets] TICKET_SIGNING_SECRET is required in production');
  }

  return LOCAL_DEV_FALLBACK_SECRET;
}

function getSigningSecretSync(override?: string): string {
  if (override) return override;
  if (_cachedSigningSecret && Date.now() < _signingSecretExpiry) {
    return _cachedSigningSecret;
  }
  if (process.env.TICKET_SIGNING_SECRET) {
    if (
      isProductionRuntime() &&
      process.env.TICKET_SIGNING_SECRET === LOCAL_DEV_FALLBACK_SECRET
    ) {
      throw new Error('[Tickets] Default dev signing secret is forbidden in production');
    }
    return process.env.TICKET_SIGNING_SECRET;
  }
  if (isProductionRuntime() || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    throw new Error(
      '[Tickets] Ticket signing secret has not been loaded; call loadTicketSigningSecret() first',
    );
  }
  return LOCAL_DEV_FALLBACK_SECRET;
}

export function generateTicketNumber(): string {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `BBE-${date}-${suffix}`;
}

// Signed token — does not encode any personal data, only a signature over the ticketId.
export function signTicket(ticketId: string, secret?: string): string {
  return crypto
    .createHmac('sha256', getSigningSecretSync(secret))
    .update(ticketId)
    .digest('hex')
    .slice(0, 32);
}

export function verifyTicketSignature(
  ticketId: string,
  signature: string,
  secret?: string,
): boolean {
  const expected = signTicket(ticketId, secret);
  if (signature.length !== expected.length) return false;
  return crypto.timingSafeEqual(
    Buffer.from(expected, 'utf8'),
    Buffer.from(signature, 'utf8'),
  );
}

export function buildQrContent(ticketId: string, secret?: string): string {
  return `bbe_ticket:${ticketId}:${signTicket(ticketId, secret)}`;
}

// Generates a QR PNG for the ticket and uploads it to S3. Returns the S3 key.
export async function generateAndStoreQrCode(
  ticketId: string,
): Promise<string> {
  const secret = await loadTicketSigningSecret();
  const content = buildQrContent(ticketId, secret);
  const pngBuffer = await QRCode.toBuffer(content, {
    type: 'png',
    width: 400,
    margin: 2,
  });
  const key = `tickets/qr/${ticketId}.png`;
  await uploadBuffer(key, pngBuffer, 'image/png');
  return key;
}

// Generates a simple one-page ticket PDF (event details + QR) and uploads it.
export async function generateAndStoreTicketPdf(
  ticket: TicketEntity,
  event: EventEntity,
  buyerName: string,
): Promise<string> {
  const secret = await loadTicketSigningSecret();
  const content = buildQrContent(ticket.id, secret);
  const qrDataUrl = await QRCode.toDataURL(content, { width: 300, margin: 2 });
  const qrPngBytes = Buffer.from(qrDataUrl.split(',')[1], 'base64');

  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([420, 600]);
  const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const bodyFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const qrImage = await pdfDoc.embedPng(qrPngBytes);

  const orange = rgb(1, 0.369, 0.188); // #FF5E30
  const dark = rgb(0.133, 0.114, 0.098); // #221D19
  const muted = rgb(0.38, 0.365, 0.349); // #615D59

  page.drawRectangle({ x: 0, y: 560, width: 420, height: 40, color: orange });
  page.drawText('Brothers Beats Events', {
    x: 20,
    y: 572,
    size: 16,
    font,
    color: rgb(1, 1, 1),
  });

  page.drawText(event.title, { x: 20, y: 520, size: 18, font, color: dark });
  const start = new Date(event.startDateTime);
  page.drawText(
    start.toLocaleString('en-IE', {
      dateStyle: 'full',
      timeStyle: 'short',
      timeZone: event.timezone || 'Europe/Dublin',
    }),
    { x: 20, y: 498, size: 11, font: bodyFont, color: muted },
  );
  page.drawText(`${event.venueName}${event.city ? `, ${event.city}` : ''}`, {
    x: 20,
    y: 482,
    size: 11,
    font: bodyFont,
    color: muted,
  });

  page.drawText(`Attendee: ${ticket.attendeeName || buyerName}`, {
    x: 20,
    y: 450,
    size: 12,
    font: bodyFont,
    color: dark,
  });
  page.drawText(`Ticket: ${ticket.ticketNumber}`, {
    x: 20,
    y: 432,
    size: 12,
    font: bodyFont,
    color: dark,
  });

  if (ticket.ticketTierNameSnapshot) {
    page.drawText(ticket.ticketTierNameSnapshot, { x: 20, y: 414, size: 11, font: bodyFont, color: dark });
  }

  page.drawImage(qrImage, { x: 110, y: 190, width: 200, height: 200 });
  page.drawText('Present this QR code at entry', {
    x: 110,
    y: 170,
    size: 10,
    font: bodyFont,
    color: muted,
  });

  const pdfBytes = await pdfDoc.save();
  const key = `tickets/pdf/${ticket.id}.pdf`;
  await uploadBuffer(key, Buffer.from(pdfBytes), 'application/pdf');
  return key;
}
