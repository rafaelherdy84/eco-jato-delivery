import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from project root first, then backend/.env as fallback
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const parseBool = (value: string | undefined, defaultValue: boolean): boolean => {
  if (value === undefined || value === '') return defaultValue;
  return ['true', '1', 'yes', 'sim'].includes(value.toLowerCase());
};

export function normalizeBasePath(value: string | undefined): string {
  const trimmed = String(value || '').trim();
  if (!trimmed || trimmed === '/') return '';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
}

function inferBasePath(baseUrl: string, explicitBasePath?: string): string {
  if (explicitBasePath !== undefined && explicitBasePath.trim() !== '') {
    return normalizeBasePath(explicitBasePath);
  }
  try {
    const parsed = new URL(baseUrl);
    return normalizeBasePath(parsed.pathname);
  } catch {
    return '';
  }
}

const resolvedBaseUrl = (
  process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`
).replace(/\/+$/, '');

export const env = {
  port: Number(process.env.PORT || 3000),
  nodeEnv: process.env.NODE_ENV || 'development',
  baseUrl: resolvedBaseUrl,
  basePath: inferBasePath(resolvedBaseUrl, process.env.BASE_PATH),
  timezone: process.env.TZ || 'America/Belem',
  demoMode: parseBool(process.env.DEMO_MODE, !process.env.GOOGLE_SHEET_ID),
  actionLinkSecret: process.env.ACTION_LINK_SECRET || 'eco-jato-dev-action-secret-change-me',
  admin: {
    password: process.env.ADMIN_PASSWORD || 'ecojato2026',
    sessionSecret:
      process.env.ADMIN_SESSION_SECRET ||
      process.env.ACTION_LINK_SECRET ||
      'eco-jato-admin-session-secret-change-me',
    googleClientId: (process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim(),
    allowedEmails: (process.env.ADMIN_ALLOWED_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
    allowPasswordLogin: parseBool(
      process.env.ADMIN_ALLOW_PASSWORD_LOGIN,
      !(process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim()
    ),
  },

  google: {
    sheetId: process.env.GOOGLE_SHEET_ID || '',
    calendarId: process.env.GOOGLE_CALENDAR_ID || 'primary',
    serviceAccountEmail: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '',
    privateKey: (process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    legacyGasWebhookUrl: process.env.LEGACY_GAS_WEBHOOK_URL || '',
  },

  mercadoPago: {
    accessToken: process.env.MP_ACCESS_TOKEN || '',
    webhookSecret: process.env.MP_WEBHOOK_SECRET || '',
    defaultPayerEmail: process.env.MP_DEFAULT_PAYER_EMAIL || 'clientes@ecojatodelivery.com.br',
  },

  gemini: {
    apiKey: process.env.GEMINI_API_KEY || '',
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    agentPersonaName: process.env.AGENT_PERSONA_NAME || 'Camila',
  },

  whatsapp: {
    provider: (process.env.WHATSAPP_PROVIDER || 'mock').toLowerCase() as 'evolution' | 'zapi' | 'mock',
    webhookSecret: process.env.WHATSAPP_WEBHOOK_SECRET || '',
    evolutionUrl: (process.env.EVOLUTION_API_URL || '').replace(/\/+$/, ''),
    evolutionApiKey: process.env.EVOLUTION_API_KEY || '',
    evolutionInstance: process.env.EVOLUTION_INSTANCE || 'ecojato',
    zapiInstanceId: process.env.ZAPI_INSTANCE_ID || '',
    zapiToken: process.env.ZAPI_TOKEN || '',
    zapiClientToken: process.env.ZAPI_CLIENT_TOKEN || '',
  },

  email: {
    host: process.env.SMTP_HOST || '',
    port: Number(process.env.SMTP_PORT || 587),
    secure: parseBool(process.env.SMTP_SECURE, false),
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.EMAIL_FROM || 'Eco Jato Delivery <operacao@ecojatodelivery.com.br>',
    adminNotificationEmail: process.env.ADMIN_NOTIFICATION_EMAIL || '',
  },
};

export function hasGoogleCredentials(): boolean {
  return Boolean(env.google.serviceAccountEmail && env.google.privateKey);
}

export function assertProductionSecretsSafe(): void {
  if (env.nodeEnv !== 'production' || env.demoMode) return;
  const insecure: string[] = [];
  if (env.actionLinkSecret === 'eco-jato-dev-action-secret-change-me') {
    insecure.push('ACTION_LINK_SECRET');
  }
  if (
    env.admin.sessionSecret === 'eco-jato-admin-session-secret-change-me' ||
    env.admin.sessionSecret === 'eco-jato-dev-action-secret-change-me'
  ) {
    insecure.push('ADMIN_SESSION_SECRET');
  }
  if (env.admin.allowPasswordLogin && env.admin.password === 'ecojato2026') {
    insecure.push('ADMIN_PASSWORD');
  }
  if (insecure.length > 0) {
    throw new Error(
      `[Config] Segredos inseguros em produção (${insecure.join(', ')}). Configure variáveis de ambiente fortes antes de iniciar.`
    );
  }
}
