import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { env } from '../config/env.js';
import { formatBelemIsoOffset } from '../utils/dateNormalizer.js';

export interface CreatePixParams {
  osCode: string;
  amount: number;
  description: string;
  payerName: string;
  payerEmail?: string;
  attempt?: number;
  forceNew?: boolean;
}

export interface PixPaymentResult {
  mpPaymentId: string;
  status: string;
  amount?: number;
  pixCopiaCola: string;
  qrCodeBase64: string;
  ticketUrl?: string;
  expiresAt: string;
  isDemo: boolean;
}

export interface MercadoPagoPaymentInfo {
  id: string;
  status: string;
  externalReference: string;
  transactionAmount: number;
  pixCopiaCola?: string;
  qrCodeBase64?: string;
  dateOfExpiration?: string;
}

export function isPixExpired(expiresAt?: string | null, bufferMs = 90_000): boolean {
  if (!expiresAt) return true;
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return true;
  return Date.now() + bufferMs >= ts;
}

function crc16Ccitt(payload: string): string {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function emvField(id: string, value: string): string {
  return `${id}${String(value.length).padStart(2, '0')}${value}`;
}

/**
 * Generates a syntactically valid EMV Pix BR Code payload for Demo Mode testing.
 */
function generateDemoPixPayload(osCode: string, amount: number): string {
  const merchantAccount =
    emvField('00', 'br.gov.bcb.pix') +
    emvField('01', 'pix@ecojatodelivery.com.br') +
    emvField('02', `ECOJATO ${osCode}`.slice(0, 25));

  const txid = osCode.replace(/[^A-Za-z0-9]/g, '').slice(0, 25) || 'ECOJATODEMO';
  const additionalData = emvField('05', txid);

  const withoutCrc =
    emvField('00', '01') +
    emvField('26', merchantAccount) +
    emvField('52', '0000') +
    emvField('53', '986') +
    emvField('54', amount.toFixed(2)) +
    emvField('58', 'BR') +
    emvField('59', 'ECO JATO DELIVERY') +
    emvField('60', 'BELEM') +
    emvField('62', additionalData) +
    '6304';

  return withoutCrc + crc16Ccitt(withoutCrc);
}

export class MercadoPagoService {
  private readonly pixCacheByOs = new Map<string, PixPaymentResult>();
  private readonly demoPaymentsById = new Map<string, MercadoPagoPaymentInfo>();

  public isDemo(): boolean {
    return env.demoMode || !env.mercadoPago.accessToken;
  }

  public getCachedPix(osCode: string): PixPaymentResult | undefined {
    const cached = this.pixCacheByOs.get(osCode);
    if (!cached) return undefined;
    if (isPixExpired(cached.expiresAt)) {
      this.pixCacheByOs.delete(osCode);
      return undefined;
    }
    return cached;
  }

  public invalidateCachedPix(osCode: string): void {
    this.pixCacheByOs.delete(osCode);
  }

  public async createPixPayment(params: CreatePixParams): Promise<PixPaymentResult> {
    const amount = Math.round(params.amount * 100) / 100;

    if (!params.forceNew) {
      const cached = this.getCachedPix(params.osCode);
      const amountMatches = !cached?.amount || Math.abs(cached.amount - amount) < 0.01;
      if (cached && cached.status === 'pending' && amountMatches) {
        return cached;
      }
    }

    const expiresDate = new Date(Date.now() + 30 * 60 * 1000);
    const expiresAt = formatBelemIsoOffset(expiresDate);
    const attempt = Math.max(1, Math.floor(params.attempt || 1));

    if (this.isDemo()) {
      const mpPaymentId = `DEMO-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
      const pixCopiaCola = generateDemoPixPayload(params.osCode, amount);
      const dataUrl = await QRCode.toDataURL(pixCopiaCola, {
        width: 280,
        margin: 1,
        color: { dark: '#0B2F26', light: '#FFFFFF' },
      });
      const qrCodeBase64 = dataUrl.replace(/^data:image\/png;base64,/, '');

      const result: PixPaymentResult = {
        mpPaymentId,
        status: 'pending',
        amount,
        pixCopiaCola,
        qrCodeBase64,
        expiresAt,
        isDemo: true,
      };

      this.pixCacheByOs.set(params.osCode, result);
      this.demoPaymentsById.set(mpPaymentId, {
        id: mpPaymentId,
        status: 'pending',
        externalReference: params.osCode,
        transactionAmount: amount,
        pixCopiaCola,
        qrCodeBase64,
        dateOfExpiration: expiresAt,
      });

      return result;
    }

    const nameParts = params.payerName.trim().split(/\s+/);
    const firstName = nameParts[0] || 'Cliente';
    const lastName = nameParts.slice(1).join(' ') || 'Eco Jato';

    const payload: Record<string, unknown> = {
      transaction_amount: amount,
      description: params.description.slice(0, 200),
      payment_method_id: 'pix',
      external_reference: params.osCode,
      date_of_expiration: expiresAt,
      payer: {
        email: params.payerEmail || env.mercadoPago.defaultPayerEmail,
        first_name: firstName,
        last_name: lastName,
      },
    };

    if (env.baseUrl.startsWith('https://')) {
      payload.notification_url = `${env.baseUrl}/api/webhooks/mercadopago`;
    }

    const idempotencyKey =
      attempt > 1 ? `ecojato-${params.osCode}-v${attempt}` : `ecojato-${params.osCode}`;

    const response = await fetch('https://api.mercadopago.com/v1/payments', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.mercadoPago.accessToken}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
    });

    const data = (await response.json()) as Record<string, any>;
    if (!response.ok) {
      throw new Error(
        `Erro Mercado Pago (${response.status}): ${data?.message || JSON.stringify(data)}`
      );
    }

    const txData = data?.point_of_interaction?.transaction_data || {};
    const pixCopiaCola = String(txData.qr_code || '');
    let qrCodeBase64 = String(txData.qr_code_base64 || '');

    if (!qrCodeBase64 && pixCopiaCola) {
      const dataUrl = await QRCode.toDataURL(pixCopiaCola, { width: 280, margin: 1 });
      qrCodeBase64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    }

    const result: PixPaymentResult = {
      mpPaymentId: String(data.id),
      status: String(data.status || 'pending'),
      amount,
      pixCopiaCola,
      qrCodeBase64,
      ticketUrl: txData.ticket_url ? String(txData.ticket_url) : undefined,
      expiresAt: String(data.date_of_expiration || expiresAt),
      isDemo: false,
    };

    this.pixCacheByOs.set(params.osCode, result);
    return result;
  }

  public async getPaymentById(mpPaymentId: string): Promise<MercadoPagoPaymentInfo | null> {
    if (this.isDemo() || mpPaymentId.startsWith('DEMO-')) {
      return this.demoPaymentsById.get(mpPaymentId) || null;
    }

    const response = await fetch(
      `https://api.mercadopago.com/v1/payments/${encodeURIComponent(mpPaymentId)}`,
      {
        headers: {
          Authorization: `Bearer ${env.mercadoPago.accessToken}`,
        },
      }
    );

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as Record<string, any>;
    const txData = data?.point_of_interaction?.transaction_data || {};

    return {
      id: String(data.id),
      status: String(data.status || ''),
      externalReference: String(data.external_reference || ''),
      transactionAmount: Number(data.transaction_amount || 0),
      pixCopiaCola: txData.qr_code ? String(txData.qr_code) : undefined,
      qrCodeBase64: txData.qr_code_base64 ? String(txData.qr_code_base64) : undefined,
      dateOfExpiration: data.date_of_expiration ? String(data.date_of_expiration) : undefined,
    };
  }

  public markDemoPaymentApproved(mpPaymentId: string): void {
    const existing = this.demoPaymentsById.get(mpPaymentId);
    if (existing) {
      existing.status = 'approved';
    }
  }

  /**
   * Validates Mercado Pago webhook HMAC-SHA256 x-signature header when MP_WEBHOOK_SECRET is configured.
   * Follows MP v2 manifest rules: lowercase alphanumeric data.id and omit empty parts.
   */
  public verifyWebhookSignature(params: {
    xSignature?: string;
    xRequestId?: string;
    dataId?: string;
  }): boolean {
    if (!env.mercadoPago.webhookSecret) return true;
    if (!params.xSignature || !params.dataId) return false;

    const parts = Object.fromEntries(
      params.xSignature.split(',').map((entry) => {
        const idx = entry.indexOf('=');
        if (idx === -1) return [entry.trim(), ''];
        return [entry.slice(0, idx).trim(), entry.slice(idx + 1).trim()];
      })
    );

    const ts = parts.ts;
    const v1 = parts.v1;
    if (!ts || !v1) return false;

    const normalizedId = /^[a-z0-9]+$/i.test(params.dataId)
      ? params.dataId.toLowerCase()
      : params.dataId;

    const manifestSegments: string[] = [];
    if (normalizedId) manifestSegments.push(`id:${normalizedId};`);
    if (params.xRequestId) manifestSegments.push(`request-id:${params.xRequestId};`);
    manifestSegments.push(`ts:${ts};`);
    const manifest = manifestSegments.join('');

    const computed = crypto
      .createHmac('sha256', env.mercadoPago.webhookSecret)
      .update(manifest)
      .digest('hex');

    const a = Buffer.from(computed, 'utf8');
    const b = Buffer.from(v1, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }
}

export const mercadoPagoService = new MercadoPagoService();
