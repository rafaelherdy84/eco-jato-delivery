import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { google, type sheets_v4 } from 'googleapis';
import { env, hasGoogleCredentials } from '../config/env.js';
import {
  AFTERNOON_SLOTS,
  CONFIRMED_GOAL_STATUSES,
  INACTIVE_BOOKING_STATUSES,
  MONTHLY_FIXED_SALARY_GOAL,
  MORNING_SLOTS,
  STANDARD_SLOTS,
  formatBRL,
  resolveBaseService,
  resolveExtraService,
  type BaseService,
  type ExtraService,
  type TimeSlot,
} from '../config/catalog.js';
import {
  addDaysToIsoDate,
  getBelemNow,
  getPhoneMatchKeyBR,
  isSlotAllowedByLeadTime,
  normalizeDateToISO,
  normalizePhoneBR,
  normalizeSlot,
  phonesMatchBR,
} from '../utils/dateNormalizer.js';
import { buildCustomerMagicLink } from '../utils/customerAuth.js';
import {
  getBillingCycleKeyForDate,
  getBillingCycleRange,
  type BillingCycleRange,
} from '../utils/billingCycle.js';
import { buildWasherPortalMagicLink } from '../utils/washerAuth.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// =============================================================================
// Schema Types — 100% compatível com Google Sheets "Eco Jato - Gestão Operacional"
// =============================================================================

export interface AgendamentoRecord {
  rowNumber?: number; // 1-based sheet row (header = 1, first data = 2)
  ID_OS: string; // Col A
  Data_Criacao: string; // Col B
  Data_Servico: string; // Col C (AAAA-MM-DD)
  Horario: string; // Col D (HH:mm)
  Cliente_Nome: string; // Col E
  Cliente_Whats: string; // Col F
  Endereco: string; // Col G
  Veiculo: string; // Col H
  Placa: string; // Col I
  Servico: string; // Col J
  Valor_Total: number; // Col K
  Status_Pagamento: string; // Col L
  Unidade_Moto: string; // Col M
  Comissao_Lavador: number; // Col N
  Status_OS: string; // Col O
  MP_Payment_ID: string; // Col P
  Cupom_Aplicado: string; // Col Q
  Extras_Adicionais: string; // Col R
}

export type BloqueioPeriodo = 'DIA_TODO' | 'MANHA' | 'TARDE' | TimeSlot;

export interface BloqueioRecord {
  Data: string; // AAAA-MM-DD
  Periodo: BloqueioPeriodo;
  Motivo: string;
}

export function normalizeBloqueioPeriodo(raw: string): BloqueioPeriodo | null {
  const cleaned = String(raw || '').trim().toUpperCase();
  if (!cleaned) return null;
  if (cleaned === 'DIA_TODO' || cleaned === 'DIA TODO' || cleaned === 'DIA') return 'DIA_TODO';
  if (cleaned === 'MANHA' || cleaned === 'MANHÃ') return 'MANHA';
  if (cleaned === 'TARDE') return 'TARDE';
  const slot = normalizeSlot(raw);
  if (slot) return slot;
  return null;
}

export interface UpsertLavadorInput {
  ID_Moto?: string;
  Nome: string;
  Sobrenome: string;
  Telefone: string;
  Moto_Modelo: string;
  Cor: string;
  Placa: string;
  Foto_URL?: string;
  Status?: 'ativo' | 'inativo';
  Email?: string;
}

export type OsPhotoStage = 'before' | 'after';

export const REQUIRED_PHOTOS_PER_STAGE = 4;

export interface OsPhotoRecord {
  id: string;
  osCode: string;
  stage: OsPhotoStage;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  uploadedByMoto: string;
}

export interface OsPhotoSummary {
  osCode: string;
  beforeCount: number;
  afterCount: number;
  requiredPerStage: number;
  readyToComplete: boolean;
  photos: OsPhotoRecord[];
}

export interface WasherExtraChargeRecord {
  id: string; // EXT-YYMMDD-XXXX
  osCode: string;
  unidadeMoto: string;
  clienteNome: string;
  clienteWhats: string;
  dataServico: string; // AAAA-MM-DD
  cycleKey: string; // AAAA-MM (fecha no último dia útil)
  extras: string[];
  valorTotal: number;
  comissaoLavador: number;
  statusPagamento: 'aguardando_pagamento' | 'pago' | 'cancelado';
  mpPaymentId: string;
  pixCopiaCola: string;
  qrCodeBase64: string;
  pixExpiresAt?: string;
  pixAttempt?: number;
  createdAt: string;
  paidAt?: string;
}

export interface WasherCycleBookingItem extends AgendamentoRecord {
  beforePhotosCount: number;
  afterPhotosCount: number;
  readyToComplete: boolean;
  fieldExtras: WasherExtraChargeRecord[];
}

export interface WasherCycleReport {
  washer: LavadorRecord;
  cycle: BillingCycleRange;
  confirmedWashesCount: number;
  completedWashesCount: number;
  goalLimit: number;
  progressPercent: number;
  isWithinFixedSalaryGoal: boolean;
  washBaseCommissionTotal: number;
  fieldExtrasCommissionTotal: number;
  fieldExtrasRevenueTotal: number;
  fieldExtrasPaidCount: number;
  totalCommissionToReceive: number;
  bookings: WasherCycleBookingItem[];
  extraCharges: WasherExtraChargeRecord[];
}

export interface DashboardWasherProgress {
  ID_Moto: string;
  NomeCompleto: string;
  Moto_Modelo: string;
  Cor: string;
  Placa: string;
  Status: string;
  Email: string;
  Telefone: string;
  confirmedCount: number;
  completedCount: number;
  goalLimit: number;
  progressPercent: number;
  isWithinFixedSalaryGoal: boolean;
  washBaseCommission: number;
  fieldExtrasCommission: number;
  fieldExtrasRevenue: number;
  totalCommission: number;
  totalRevenue: number;
  statusLabel: string;
  portalMagicLink: string;
}

export interface CustomerVehicle {
  veiculo: string;
  placa: string;
}

export interface CustomerProfile {
  clienteWhats: string;
  clienteNome: string;
  endereco: string;
  veiculos: CustomerVehicle[];
  ultimoServico?: string;
  ultimaLavagem?: string;
  totalAgendamentos: number;
  lavagensConfirmadas: number;
}

export interface DashboardCustomerCRM {
  clienteWhats: string;
  clienteNome: string;
  veiculos: string[];
  placas: string[];
  ultimoEndereco: string;
  totalAgendamentos: number;
  lavagensConfirmadas: number;
  totalGasto: number;
  ultimaLavagem: string;
  diasSemLavar: number | null;
  precisaReativacao: boolean;
  magicLink: string;
}

export interface DashboardAnalytics {
  monthKey: string;
  cycleRange: BillingCycleRange;
  todayIso: string;
  kpis: {
    faturamentoConfirmadoMes: number;
    faturamentoHoje: number;
    receitaPendentePix: number;
    ticketMedio: number;
    totalAgendamentosMes: number;
    confirmadosMes: number;
    concluidosMes: number;
    emDeslocamentoMes: number;
    pendentesMes: number;
    canceladosMes: number;
    taxaConversao: number;
    totalComissoesLavagensMes: number;
    totalFieldExtrasCommissionMes: number;
    totalComissoesMes: number;
    agendamentosHoje: number;
    pendentesExpiradosCount: number;
    lavadoresAtivos: number;
    cuponsAtivos: number;
    bloqueiosFuturos: number;
  };
  washerProgress: DashboardWasherProgress[];
  dailySeries: Array<{
    date: string;
    label: string;
    confirmedCount: number;
    revenue: number;
    pendingCount: number;
  }>;
  serviceBreakdown: Array<{
    servico: string;
    count: number;
    revenue: number;
  }>;
  extraBreakdown: Array<{
    extra: string;
    count: number;
    attachRatePercent: number;
  }>;
  couponStats: Array<{
    codigo: string;
    tipo: 'PORCENTAGEM' | 'FIXO';
    valor: number;
    status: 'ativo' | 'inativo';
    usesConfirmed: number;
    usesTotal: number;
    revenueGenerated: number;
  }>;
  customers: DashboardCustomerCRM[];
}

export interface CupomRecord {
  Codigo: string;
  Tipo: 'PORCENTAGEM' | 'FIXO';
  Valor: number;
  Status: 'ativo' | 'inativo';
}

export interface LavadorRecord {
  ID_Moto: string;
  Nome: string;
  Sobrenome: string;
  Telefone: string;
  Moto_Modelo: string;
  Cor: string;
  Placa: string;
  Foto_URL: string;
  Status: string;
  Email: string;
}

export interface CouponValidationResult {
  valid: boolean;
  codigo: string;
  tipo?: 'PORCENTAGEM' | 'FIXO';
  valorDesconto: number;
  valorBruto: number;
  valorFinal: number;
  message: string;
}

export interface SlotAvailabilityResult {
  date: string; // AAAA-MM-DD
  availableSlots: TimeSlot[];
  blockedSlots: Array<{ slot: TimeSlot; reason: string }>;
  dayBlockedReason?: string;
}

export interface CommissionCalculation {
  monthKey: string;
  unidadeMoto: string;
  confirmedCountBefore: number;
  washNumberInMonth: number;
  goalLimit: number;
  isWithinFixedSalaryGoal: boolean;
  fullTableCommission: number;
  recordedCommission: number;
  operationalLabel: string;
}

export type PaymentMode = 'antecipado' | 'antes_servico' | 'apos_lavagem';

export interface OperationalSettings {
  allowBookingWithoutPrepayment: boolean;
  allowPostpaidForNewCustomers: boolean;
  autoChargeOnEnRoute: boolean;
}

export const DEFAULT_OPERATIONAL_SETTINGS: OperationalSettings = {
  allowBookingWithoutPrepayment: true,
  allowPostpaidForNewCustomers: true,
  autoChargeOnEnRoute: true,
};

export interface OsPaymentMeta {
  paymentMode: PaymentMode;
  paymentUrl?: string;
  pixCopiaCola?: string;
  qrCodeBase64?: string;
  pixExpiresAt?: string;
  pixAttempt?: number;
  pixAmount?: number;
  chargeSentAt?: string;
  completedAt?: string;
  preWashReminderSentAt?: string;
  postpaidReminderSentAt?: string;
  latePaymentAlertAt?: string;
}

export interface DailyBriefingWasherState {
  date: string;
  status: 'sent' | 'failed';
  attempts: number;
  lastError?: string;
  updatedAt: string;
}

export interface CreateBookingInput {
  clienteNome: string;
  clienteWhats: string;
  endereco: string;
  veiculo: string;
  placa: string;
  servico: string;
  extras?: string[];
  data: string;
  horario: string;
  cupom?: string;
  unidadeMoto?: string;
  mpPaymentId?: string;
  paymentMode?: PaymentMode;
}

export interface BookingCreationPreview {
  baseService: BaseService;
  extraServices: ExtraService[];
  valorBruto: number;
  desconto: number;
  valorFinal: number;
  cupomAplicado: string;
  dataIso: string;
  horario: TimeSlot;
  washer: LavadorRecord;
  commission: CommissionCalculation;
}

interface LocalDemoDB {
  agendamentos: AgendamentoRecord[];
  bloqueios: BloqueioRecord[];
  cupons: CupomRecord[];
  lavadores: LavadorRecord[];
  osPhotos?: OsPhotoRecord[];
  washerExtraCharges?: WasherExtraChargeRecord[];
  lastDailyBriefingDate?: string;
  dailyBriefingByWasher?: Record<string, DailyBriefingWasherState>;
  settings?: Partial<OperationalSettings>;
  osPaymentMeta?: Record<string, OsPaymentMeta>;
}

const SHEET_TABS = {
  AGENDAMENTOS: 'Agendamentos',
  BLOQUEIOS: 'Bloqueios',
  CUPONS: 'Cupons',
  LAVADORES: 'Lavadores',
} as const;

const DEFAULT_DEMO_DB: LocalDemoDB = {
  agendamentos: [],
  bloqueios: [],
  cupons: [
    { Codigo: 'ECO10', Tipo: 'PORCENTAGEM', Valor: 10, Status: 'ativo' },
    { Codigo: 'BELEM15', Tipo: 'FIXO', Valor: 15, Status: 'ativo' },
    { Codigo: 'EXPIRADO20', Tipo: 'PORCENTAGEM', Valor: 20, Status: 'inativo' },
  ],
  lavadores: [
    {
      ID_Moto: 'MOTO-01',
      Nome: 'Carlos Eduardo',
      Sobrenome: 'Silva',
      Telefone: '5591999990001',
      Moto_Modelo: 'Honda Fan 125',
      Cor: 'Preta',
      Placa: 'QVA-4B12',
      Foto_URL: '',
      Status: 'ativo',
      Email: 'carlos.lavador@ecojatodelivery.com.br',
    },
  ],
  osPhotos: [],
  washerExtraCharges: [],
  lastDailyBriefingDate: '',
  settings: { ...DEFAULT_OPERATIONAL_SETTINGS },
  osPaymentMeta: {},
};

function parseMoney(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const cleaned = String(value ?? '0')
    .replace(/R\$/gi, '')
    .replace(/\s+/g, '')
    .replace(/\.(?=\d{3}(?:,|$))/g, '')
    .replace(',', '.');
  const num = Number(cleaned);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
}

function rowToAgendamento(row: string[], rowNumber: number): AgendamentoRecord {
  let normalizedDate = (row[2] || '').trim();
  if (normalizedDate) {
    try {
      normalizedDate = normalizeDateToISO(normalizedDate);
    } catch {
      // Keep raw string if legacy row has malformed date
    }
  }

  return {
    rowNumber,
    ID_OS: (row[0] || '').trim(),
    Data_Criacao: (row[1] || '').trim(),
    Data_Servico: normalizedDate,
    Horario: normalizeSlot(row[3] || '') || (row[3] || '').trim(),
    Cliente_Nome: (row[4] || '').trim(),
    Cliente_Whats: (row[5] || '').trim(),
    Endereco: (row[6] || '').trim(),
    Veiculo: (row[7] || '').trim(),
    Placa: (row[8] || '').trim().toUpperCase(),
    Servico: (row[9] || '').trim(),
    Valor_Total: parseMoney(row[10]),
    Status_Pagamento: (row[11] || '').trim().toLowerCase(),
    Unidade_Moto: (row[12] || 'MOTO-01').trim(),
    Comissao_Lavador: parseMoney(row[13]),
    Status_OS: (row[14] || '').trim().toLowerCase(),
    MP_Payment_ID: (row[15] || '').trim(),
    Cupom_Aplicado: (row[16] || '').trim(),
    Extras_Adicionais: (row[17] || '').trim(),
  };
}

function escapeSheetFormula(value: string): string {
  const str = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function agendamentoToRow(record: AgendamentoRecord): (string | number)[] {
  return [
    record.ID_OS, // A
    record.Data_Criacao, // B
    record.Data_Servico, // C
    record.Horario, // D
    escapeSheetFormula(record.Cliente_Nome), // E
    escapeSheetFormula(record.Cliente_Whats), // F
    escapeSheetFormula(record.Endereco), // G
    escapeSheetFormula(record.Veiculo), // H
    escapeSheetFormula(record.Placa), // I
    escapeSheetFormula(record.Servico), // J
    Number(record.Valor_Total.toFixed(2)), // K
    record.Status_Pagamento, // L
    record.Unidade_Moto, // M
    Number(record.Comissao_Lavador.toFixed(2)), // N
    record.Status_OS, // O
    record.MP_Payment_ID, // P
    escapeSheetFormula(record.Cupom_Aplicado), // Q
    escapeSheetFormula(record.Extras_Adicionais), // R
  ];
}

export class SheetsService {
  private sheetsClient: sheets_v4.Sheets | null = null;
  private demoDbPath: string;
  private memoryDemoDb: LocalDemoDB | null = null;
  private cachedDiskDb: LocalDemoDB | null = null;
  private cachedDiskPath = '';
  private readonly useDemoStorage: boolean;
  private readonly writeLocks = new Map<string, Promise<unknown>>();
  private readonly sheetReadCache = new Map<string, { expiresAt: number; data: unknown }>();
  private readonly SHEET_CACHE_TTL_MS = 10_000;

  constructor(options?: { demoMode?: boolean; demoDbPath?: string; initialDemoData?: Partial<LocalDemoDB> }) {
    this.useDemoStorage =
      options?.demoMode ?? (env.demoMode || !env.google.sheetId || !hasGoogleCredentials());
    this.demoDbPath =
      options?.demoDbPath ?? path.resolve(__dirname, '../../data/demo-db.json');

    if (this.useDemoStorage) {
      if (options?.initialDemoData) {
        this.memoryDemoDb = {
          agendamentos: [...(options.initialDemoData.agendamentos ?? [])],
          bloqueios: [...(options.initialDemoData.bloqueios ?? [])],
          cupons: [...(options.initialDemoData.cupons ?? DEFAULT_DEMO_DB.cupons)],
          lavadores: [...(options.initialDemoData.lavadores ?? DEFAULT_DEMO_DB.lavadores)],
          osPhotos: [...(options.initialDemoData.osPhotos ?? [])],
          washerExtraCharges: [...(options.initialDemoData.washerExtraCharges ?? [])],
          lastDailyBriefingDate: options.initialDemoData.lastDailyBriefingDate ?? '',
          dailyBriefingByWasher: { ...(options.initialDemoData.dailyBriefingByWasher ?? {}) },
          settings: {
            ...DEFAULT_OPERATIONAL_SETTINGS,
            ...(options.initialDemoData.settings ?? {}),
          },
          osPaymentMeta: { ...(options.initialDemoData.osPaymentMeta ?? {}) },
        };
      }
    }
  }

  public isDemoStorage(): boolean {
    return this.useDemoStorage;
  }

  public setDemoDbPath(nextPath: string): void {
    this.demoDbPath = nextPath;
    this.cachedDiskDb = null;
    this.cachedDiskPath = '';
  }

  public getDemoDbPath(): string {
    return this.demoDbPath;
  }

  public getPhotosRootDir(): string {
    return path.join(path.dirname(this.demoDbPath), 'photos');
  }

  public getBackupsDir(): string {
    return path.join(path.dirname(this.demoDbPath), 'backups');
  }

  private invalidateSheetCache(tabKey?: string): void {
    if (!tabKey) {
      this.sheetReadCache.clear();
      return;
    }
    this.sheetReadCache.delete(tabKey);
  }

  private getCachedSheetRead<T>(tabKey: string): T | null {
    const entry = this.sheetReadCache.get(tabKey);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.sheetReadCache.delete(tabKey);
      return null;
    }
    return entry.data as T;
  }

  private setCachedSheetRead(tabKey: string, data: unknown): void {
    this.sheetReadCache.set(tabKey, {
      expiresAt: Date.now() + this.SHEET_CACHE_TTL_MS,
      data,
    });
  }

  /**
   * Serializes concurrent mutations on the same key (slot lock or OS confirmation lock)
   * to enforce strict anti-duplicity.
   */
  public async withLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.writeLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => gate);
    this.writeLocks.set(lockKey, chained);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.writeLocks.get(lockKey) === chained) {
        this.writeLocks.delete(lockKey);
      }
    }
  }

  private getGoogleSheetsClient(): sheets_v4.Sheets {
    if (this.sheetsClient) return this.sheetsClient;

    const auth = new google.auth.JWT({
      email: env.google.serviceAccountEmail,
      key: env.google.privateKey,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });

    this.sheetsClient = google.sheets({ version: 'v4', auth });
    return this.sheetsClient;
  }

  private hydrateDemoDb(parsed: Partial<LocalDemoDB>): LocalDemoDB {
    return {
      agendamentos: Array.isArray(parsed.agendamentos) ? [...parsed.agendamentos] : [],
      bloqueios: Array.isArray(parsed.bloqueios) ? [...parsed.bloqueios] : [],
      cupons: Array.isArray(parsed.cupons)
        ? [...parsed.cupons]
        : JSON.parse(JSON.stringify(DEFAULT_DEMO_DB.cupons)),
      lavadores: Array.isArray(parsed.lavadores)
        ? [...parsed.lavadores]
        : JSON.parse(JSON.stringify(DEFAULT_DEMO_DB.lavadores)),
      osPhotos: Array.isArray(parsed.osPhotos) ? [...parsed.osPhotos] : [],
      washerExtraCharges: Array.isArray(parsed.washerExtraCharges) ? [...parsed.washerExtraCharges] : [],
      lastDailyBriefingDate: parsed.lastDailyBriefingDate || '',
      dailyBriefingByWasher: parsed.dailyBriefingByWasher ? { ...parsed.dailyBriefingByWasher } : {},
      settings: {
        ...DEFAULT_OPERATIONAL_SETTINGS,
        ...(parsed.settings || {}),
      },
      osPaymentMeta: parsed.osPaymentMeta ? { ...parsed.osPaymentMeta } : {},
    };
  }

  private loadDemoDb(): LocalDemoDB {
    if (this.memoryDemoDb) return this.memoryDemoDb;
    if (this.cachedDiskDb && this.cachedDiskPath === this.demoDbPath) {
      return this.cachedDiskDb;
    }

    if (fs.existsSync(this.demoDbPath)) {
      try {
        const raw = fs.readFileSync(this.demoDbPath, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<LocalDemoDB>;
        const hydrated = this.hydrateDemoDb(parsed);
        this.cachedDiskDb = hydrated;
        this.cachedDiskPath = this.demoDbPath;
        return hydrated;
      } catch (error) {
        // NUNCA apagar silenciosamente um banco corrompido! Preserva cópia e tenta último backup válido.
        const corruptCopy = `${this.demoDbPath}.corrupt-${Date.now()}.bak`;
        try {
          fs.copyFileSync(this.demoDbPath, corruptCopy);
          console.error(`[SheetsService] CRÍTICO: demo-db.json inválido! Cópia preservada em ${corruptCopy}`, error);
        } catch {
          console.error('[SheetsService] CRÍTICO: demo-db.json inválido:', error);
        }

        const recovered = this.tryLoadLatestBackupDb();
        if (recovered) {
          console.warn('[SheetsService] Banco recuperado automaticamente a partir do último backup diário!');
          this.saveDemoDb(recovered);
          return recovered;
        }
        throw new Error(
          `Falha ao ler o banco de dados local (${this.demoDbPath}). Arquivo original preservado em ${corruptCopy}.`
        );
      }
    }

    const fresh: LocalDemoDB = JSON.parse(JSON.stringify(DEFAULT_DEMO_DB));
    this.saveDemoDb(fresh);
    return fresh;
  }

  private tryLoadLatestBackupDb(): LocalDemoDB | null {
    try {
      const backupsDir = this.getBackupsDir();
      if (!fs.existsSync(backupsDir)) return null;
      const files = fs
        .readdirSync(backupsDir)
        .filter((f) => f.startsWith('ecojato-backup-') && f.endsWith('.json'))
        .sort()
        .reverse();
      for (const file of files) {
        try {
          const raw = fs.readFileSync(path.join(backupsDir, file), 'utf-8');
          const parsed = JSON.parse(raw) as { data?: Partial<LocalDemoDB> } & Partial<LocalDemoDB>;
          const candidate = parsed.data || parsed;
          if (Array.isArray(candidate.agendamentos)) {
            return this.hydrateDemoDb(candidate);
          }
        } catch {
          // try older snapshot
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  private saveDemoDb(db: LocalDemoDB): void {
    if (this.memoryDemoDb) {
      this.memoryDemoDb = db;
      return;
    }
    const dir = path.dirname(this.demoDbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const payload = JSON.stringify(db, null, 2);
    const tmpPath = `${this.demoDbPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, payload, 'utf-8');
      fs.renameSync(tmpPath, this.demoDbPath);
      this.cachedDiskDb = db;
      this.cachedDiskPath = this.demoDbPath;
    } catch (error) {
      // Descarta cache em RAM para não divergir do disco e limpa arquivo .tmp órfão
      this.cachedDiskDb = null;
      this.cachedDiskPath = '';
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
      throw error;
    }
  }

  public async getDatabaseBackupPayload(): Promise<{
    exportedAt: string;
    storageMode: 'local_volume' | 'google_sheets';
    data: LocalDemoDB;
  }> {
    const db = this.loadDemoDb();
    const cloned = JSON.parse(JSON.stringify(db)) as LocalDemoDB;
    if (!this.useDemoStorage) {
      const [agendamentos, bloqueios, cupons, lavadores] = await Promise.all([
        this.listAgendamentos(),
        this.listBloqueios(),
        this.listCupons(),
        this.listLavadores(),
      ]);
      cloned.agendamentos = agendamentos;
      cloned.bloqueios = bloqueios;
      cloned.cupons = cupons;
      cloned.lavadores = lavadores;
    }
    return {
      exportedAt: getBelemNow().isoDateTime,
      storageMode: this.useDemoStorage ? 'local_volume' : 'google_sheets',
      data: cloned,
    };
  }

  public async createDailyBackupSnapshot(referenceDate: Date = new Date()): Promise<{
    created: boolean;
    filename: string;
    totalSnapshots: number;
  }> {
    const todayIso = getBelemNow(referenceDate).isoDate;
    const filename = `ecojato-backup-${todayIso}.json`;
    if (this.memoryDemoDb) {
      return { created: false, filename, totalSnapshots: 0 };
    }
    const backupsDir = this.getBackupsDir();
    if (!fs.existsSync(backupsDir)) {
      fs.mkdirSync(backupsDir, { recursive: true });
    }
    const targetPath = path.join(backupsDir, filename);
    const alreadyExists = fs.existsSync(targetPath);
    const payload = await this.getDatabaseBackupPayload();
    const tmpPath = `${targetPath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmpPath, targetPath);
    } catch (error) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw error;
    }

    // Mantém os últimos 14 backups diários rotativos
    const files = fs
      .readdirSync(backupsDir)
      .filter((f) => f.startsWith('ecojato-backup-') && f.endsWith('.json'))
      .sort();
    while (files.length > 14) {
      const oldest = files.shift();
      if (oldest) {
        try {
          fs.unlinkSync(path.join(backupsDir, oldest));
        } catch {
          // ignore
        }
      }
    }
    return { created: !alreadyExists, filename, totalSnapshots: files.length };
  }

  // ===========================================================================
  // Read Operations (4 abas oficiais)
  // ===========================================================================

  public async listAgendamentos(): Promise<AgendamentoRecord[]> {
    if (this.useDemoStorage) {
      const db = this.loadDemoDb();
      return db.agendamentos.map((item, idx) => ({ ...item, rowNumber: idx + 2 }));
    }

    const cached = this.getCachedSheetRead<AgendamentoRecord[]>('agendamentos');
    if (cached) return cached.map((item) => ({ ...item }));

    const client = this.getGoogleSheetsClient();
    const res = await client.spreadsheets.values.get({
      spreadsheetId: env.google.sheetId,
      range: `${SHEET_TABS.AGENDAMENTOS}!A2:R`,
    });

    const rows = res.data.values || [];
    const list = rows
      .map((row, index) => rowToAgendamento(row as string[], index + 2))
      .filter((record) => Boolean(record.ID_OS));
    this.setCachedSheetRead('agendamentos', list);
    return list.map((item) => ({ ...item }));
  }

  public async listBloqueios(): Promise<BloqueioRecord[]> {
    if (this.useDemoStorage) {
      return this.loadDemoDb().bloqueios
        .map((item) => {
          const periodo = normalizeBloqueioPeriodo(item.Periodo);
          if (!periodo) return null;
          return {
            Data: normalizeDateToISO(item.Data),
            Periodo: periodo,
            Motivo: String(item.Motivo || 'Bloqueio operacional').trim(),
          };
        })
        .filter((item): item is BloqueioRecord => Boolean(item));
    }

    const client = this.getGoogleSheetsClient();
    const res = await client.spreadsheets.values.get({
      spreadsheetId: env.google.sheetId,
      range: `${SHEET_TABS.BLOQUEIOS}!A2:C`,
    });

    const rows = res.data.values || [];
    const results: BloqueioRecord[] = [];
    for (const row of rows) {
      const rawDate = String(row[0] || '').trim();
      const rawPeriodo = String(row[1] || '').trim();
      if (!rawDate || !rawPeriodo) continue;
      try {
        const normalizedDate = normalizeDateToISO(rawDate);
        const periodo = normalizeBloqueioPeriodo(rawPeriodo);
        if (!periodo) continue;
        results.push({
          Data: normalizedDate,
          Periodo: periodo,
          Motivo: String(row[2] || 'Bloqueio operacional').trim(),
        });
      } catch {
        // Ignore invalid legacy row
      }
    }
    return results;
  }

  public async listCupons(): Promise<CupomRecord[]> {
    if (this.useDemoStorage) {
      return this.loadDemoDb().cupons.map((c) => ({ ...c }));
    }

    const client = this.getGoogleSheetsClient();
    const res = await client.spreadsheets.values.get({
      spreadsheetId: env.google.sheetId,
      range: `${SHEET_TABS.CUPONS}!A2:D`,
    });

    const rows = res.data.values || [];
    return rows
      .filter((row) => Boolean(row[0]))
      .map((row) => ({
        Codigo: String(row[0] || '').trim().toUpperCase(),
        Tipo:
          String(row[1] || '')
            .trim()
            .toUpperCase()
            .includes('PORC')
            ? 'PORCENTAGEM'
            : 'FIXO',
        Valor: parseMoney(row[2]),
        Status:
          String(row[3] || '')
            .trim()
            .toLowerCase() === 'ativo'
            ? 'ativo'
            : 'inativo',
      }));
  }

  public async listLavadores(): Promise<LavadorRecord[]> {
    if (this.useDemoStorage) {
      return this.loadDemoDb().lavadores.map((w) => ({ ...w }));
    }

    const client = this.getGoogleSheetsClient();
    const res = await client.spreadsheets.values.get({
      spreadsheetId: env.google.sheetId,
      range: `${SHEET_TABS.LAVADORES}!A2:J`,
    });

    const rows = res.data.values || [];
    const lavadores = rows
      .filter((row) => Boolean(row[0]))
      .map((row) => ({
        ID_Moto: String(row[0] || '').trim(),
        Nome: String(row[1] || '').trim(),
        Sobrenome: String(row[2] || '').trim(),
        Telefone: normalizePhoneBR(String(row[3] || '')),
        Moto_Modelo: String(row[4] || '').trim(),
        Cor: String(row[5] || '').trim(),
        Placa: String(row[6] || '').trim().toUpperCase(),
        Foto_URL: String(row[7] || '').trim(),
        Status: String(row[8] || 'ativo').trim().toLowerCase(),
        Email: String(row[9] || '').trim(),
      }));

    return lavadores.length > 0
      ? lavadores
      : DEFAULT_DEMO_DB.lavadores.map((w) => ({ ...w }));
  }

  public async getActiveLavadores(): Promise<LavadorRecord[]> {
    const all = await this.listLavadores();
    const active = all.filter((w) => w.Status === 'ativo');
    return active.length > 0 ? active : all;
  }

  // ===========================================================================
  // Availability & Bloqueios + Trava 2h de Antecedência (UTC-3 Belém)
  // ===========================================================================

  private computeAvailabilityForDate(params: {
    isoDate: string;
    referenceDate: Date;
    bloqueios: BloqueioRecord[];
    agendamentos: AgendamentoRecord[];
    activeWashers: LavadorRecord[];
  }): SlotAvailabilityResult {
    const { isoDate, referenceDate, bloqueios, agendamentos, activeWashers } = params;
    const nowBelem = getBelemNow(referenceDate);

    if (isoDate < nowBelem.isoDate) {
      return {
        date: isoDate,
        availableSlots: [],
        blockedSlots: STANDARD_SLOTS.map((slot) => ({
          slot,
          reason: 'Data anterior ao dia atual',
        })),
        dayBlockedReason: 'Não é possível agendar para datas passadas.',
      };
    }

    const dayBlocks = bloqueios.filter((b) => b.Data === isoDate);
    const fullDayBlock = dayBlocks.find((b) => b.Periodo === 'DIA_TODO');
    if (fullDayBlock) {
      return {
        date: isoDate,
        availableSlots: [],
        blockedSlots: STANDARD_SLOTS.map((slot) => ({
          slot,
          reason: fullDayBlock.Motivo || 'Dia bloqueado operacionalmente',
        })),
        dayBlockedReason: fullDayBlock.Motivo || 'Agenda fechada nesta data.',
      };
    }

    const morningBlock = dayBlocks.find((b) => b.Periodo === 'MANHA');
    const afternoonBlock = dayBlocks.find((b) => b.Periodo === 'TARDE');

    const activeBookingsOnDate = agendamentos.filter(
      (a) =>
        a.Data_Servico === isoDate &&
        !INACTIVE_BOOKING_STATUSES.has(a.Status_OS.toLowerCase()) &&
        !INACTIVE_BOOKING_STATUSES.has(a.Status_Pagamento.toLowerCase())
    );

    const totalWasherCapacity = Math.max(1, activeWashers.length);
    const availableSlots: TimeSlot[] = [];
    const blockedSlots: Array<{ slot: TimeSlot; reason: string }> = [];

    for (const slot of STANDARD_SLOTS) {
      if (morningBlock && MORNING_SLOTS.includes(slot)) {
        blockedSlots.push({
          slot,
          reason: morningBlock.Motivo || 'Período da manhã bloqueado',
        });
        continue;
      }

      if (afternoonBlock && AFTERNOON_SLOTS.includes(slot)) {
        blockedSlots.push({
          slot,
          reason: afternoonBlock.Motivo || 'Período da tarde bloqueado',
        });
        continue;
      }

      const slotBlock = dayBlocks.find((b) => b.Periodo === slot);
      if (slotBlock) {
        blockedSlots.push({
          slot,
          reason: slotBlock.Motivo || `Horário ${slot} bloqueado operacionalmente`,
        });
        continue;
      }

      if (!isSlotAllowedByLeadTime(isoDate, slot, referenceDate)) {
        blockedSlots.push({
          slot,
          reason: 'Antecedência mínima de 2 horas para agendamentos no mesmo dia',
        });
        continue;
      }

      const bookingsInSlot = activeBookingsOnDate.filter((a) => a.Horario === slot);
      const busyMotosInSlot = new Set(
        bookingsInSlot.map((a) => String(a.Unidade_Moto || '').trim().toUpperCase()).filter(Boolean)
      );
      const hasFreeActiveWasher =
        activeWashers.length > 0
          ? activeWashers.some((w) => !busyMotosInSlot.has(w.ID_Moto.toUpperCase()))
          : bookingsInSlot.length < totalWasherCapacity;
      if (!hasFreeActiveWasher) {
        blockedSlots.push({
          slot,
          reason: 'Horário já reservado',
        });
        continue;
      }

      availableSlots.push(slot);
    }

    return {
      date: isoDate,
      availableSlots,
      blockedSlots,
    };
  }

  public async consultarHorariosDisponiveis(
    dateInput: string,
    referenceDate: Date = new Date()
  ): Promise<SlotAvailabilityResult> {
    const isoDate = normalizeDateToISO(dateInput, referenceDate);
    const nowBelem = getBelemNow(referenceDate);

    if (isoDate < nowBelem.isoDate) {
      return {
        date: isoDate,
        availableSlots: [],
        blockedSlots: STANDARD_SLOTS.map((slot) => ({
          slot,
          reason: 'Data anterior ao dia atual',
        })),
        dayBlockedReason: 'Não é possível agendar para datas passadas.',
      };
    }

    const [bloqueios, agendamentos, activeWashers] = await Promise.all([
      this.listBloqueios(),
      this.listAgendamentos(),
      this.getActiveLavadores(),
    ]);

    return this.computeAvailabilityForDate({
      isoDate,
      referenceDate,
      bloqueios,
      agendamentos,
      activeWashers,
    });
  }

  /**
   * Consulta a disponibilidade real dos próximos N dias em uma única leitura do banco/Sheets.
   */
  public async consultarProximosDiasDisponiveis(
    daysCount = 10,
    referenceDate: Date = new Date()
  ): Promise<SlotAvailabilityResult[]> {
    const nowBelem = getBelemNow(referenceDate);
    const totalDays = Math.max(1, Math.min(30, daysCount));

    const [bloqueios, agendamentos, activeWashers] = await Promise.all([
      this.listBloqueios(),
      this.listAgendamentos(),
      this.getActiveLavadores(),
    ]);

    const results: SlotAvailabilityResult[] = [];
    for (let i = 0; i < totalDays; i += 1) {
      const isoDate = addDaysToIsoDate(nowBelem.isoDate, i);
      results.push(
        this.computeAvailabilityForDate({
          isoDate,
          referenceDate,
          bloqueios,
          agendamentos,
          activeWashers,
        })
      );
    }
    return results;
  }

  /**
   * Encontra a primeira data com ao menos 1 horário disponível nos próximos N dias em 1 única consulta.
   */
  public async findFirstAvailableDate(
    fromDateInput?: string,
    maxDays = 14,
    referenceDate: Date = new Date()
  ): Promise<{
    selectedDate: string;
    availability: SlotAvailabilityResult;
    checkedDays: number;
  }> {
    const nowBelem = getBelemNow(referenceDate);
    const startIso = fromDateInput ? normalizeDateToISO(fromDateInput, referenceDate) : nowBelem.isoDate;
    const effectiveStart = startIso < nowBelem.isoDate ? nowBelem.isoDate : startIso;
    const totalDays = Math.max(1, Math.min(30, maxDays));

    const [bloqueios, agendamentos, activeWashers] = await Promise.all([
      this.listBloqueios(),
      this.listAgendamentos(),
      this.getActiveLavadores(),
    ]);

    let firstChecked: SlotAvailabilityResult | null = null;
    for (let i = 0; i < totalDays; i += 1) {
      const isoDate = addDaysToIsoDate(effectiveStart, i);
      const avail = this.computeAvailabilityForDate({
        isoDate,
        referenceDate,
        bloqueios,
        agendamentos,
        activeWashers,
      });
      if (!firstChecked) firstChecked = avail;
      if (avail.availableSlots.length > 0) {
        return {
          selectedDate: isoDate,
          availability: avail,
          checkedDays: i + 1,
        };
      }
    }

    return {
      selectedDate: effectiveStart,
      availability: firstChecked!,
      checkedDays: totalDays,
    };
  }

  // ===========================================================================
  // Cupons
  // ===========================================================================

  public async validarCupom(
    codigoInput: string,
    valorBruto: number
  ): Promise<CouponValidationResult> {
    const codigo = String(codigoInput || '').trim().toUpperCase();
    const safeBruto = Math.max(0, Math.round(valorBruto * 100) / 100);

    if (!codigo) {
      return {
        valid: false,
        codigo: '',
        valorDesconto: 0,
        valorBruto: safeBruto,
        valorFinal: safeBruto,
        message: 'Nenhum cupom informado.',
      };
    }

    const cupons = await this.listCupons();
    const cupom = cupons.find((c) => c.Codigo.toUpperCase() === codigo);

    if (!cupom) {
      return {
        valid: false,
        codigo,
        valorDesconto: 0,
        valorBruto: safeBruto,
        valorFinal: safeBruto,
        message: `Cupom "${codigo}" não encontrado.`,
      };
    }

    if (cupom.Status !== 'ativo') {
      return {
        valid: false,
        codigo,
        tipo: cupom.Tipo,
        valorDesconto: 0,
        valorBruto: safeBruto,
        valorFinal: safeBruto,
        message: `O cupom "${codigo}" está inativo ou expirado.`,
      };
    }

    let desconto =
      cupom.Tipo === 'PORCENTAGEM'
        ? (safeBruto * cupom.Valor) / 100
        : cupom.Valor;

    desconto = Math.min(safeBruto, Math.max(0, Math.round(desconto * 100) / 100));
    const valorFinal = Math.max(1, Math.round((safeBruto - desconto) * 100) / 100);

    return {
      valid: true,
      codigo: cupom.Codigo,
      tipo: cupom.Tipo,
      valorDesconto: desconto,
      valorBruto: safeBruto,
      valorFinal,
      message:
        cupom.Tipo === 'PORCENTAGEM'
          ? `Cupom ${cupom.Codigo} aplicado: ${cupom.Valor}% de desconto (-${formatBRL(desconto)}).`
          : `Cupom ${cupom.Codigo} aplicado: desconto de ${formatBRL(desconto)}.`,
    };
  }

  // ===========================================================================
  // Regra de Comissão Mensal (Meta 50 Lavagens = Salário Fixo -> 51ª libera comissão)
  // ===========================================================================

  public isConfirmedForMonthlyGoal(record: AgendamentoRecord): boolean {
    const payStatus = (record.Status_Pagamento || '').toLowerCase();
    const osStatus = (record.Status_OS || '').toLowerCase();

    if (INACTIVE_BOOKING_STATUSES.has(payStatus) || INACTIVE_BOOKING_STATUSES.has(osStatus)) {
      return false;
    }

    // Só contabiliza faturamento confirmado e Meta 50 quando o pagamento Pix estiver efetivamente pago!
    return payStatus === 'pago' || payStatus === 'approved';
  }

  public async calculateCommissionForWash(params: {
    dataServicoIso: string;
    unidadeMoto: string;
    baseService: BaseService;
    extraServices: ExtraService[];
    excludeOsId?: string;
  }): Promise<CommissionCalculation> {
    const monthKey = getBillingCycleKeyForDate(params.dataServicoIso);
    const agendamentos = await this.listAgendamentos();

    const confirmedCountBefore = agendamentos.filter((item) => {
      if (params.excludeOsId && item.ID_OS === params.excludeOsId) return false;
      if (!item.Data_Servico) return false;
      if (getBillingCycleKeyForDate(item.Data_Servico) !== monthKey) return false;
      if (item.Unidade_Moto.toUpperCase() !== params.unidadeMoto.toUpperCase()) return false;
      return this.isConfirmedForMonthlyGoal(item);
    }).length;

    const washNumberInMonth = confirmedCountBefore + 1;
    const extrasCommission = params.extraServices.reduce((sum, e) => sum + e.commission, 0);
    const fullTableCommission =
      Math.round((params.baseService.commission + extrasCommission) * 100) / 100;

    const isWithinFixedSalaryGoal = washNumberInMonth <= MONTHLY_FIXED_SALARY_GOAL;
    const recordedCommission = isWithinFixedSalaryGoal ? 0.0 : fullTableCommission;

    const operationalLabel = isWithinFixedSalaryGoal
      ? `Lavagem #${washNumberInMonth} de ${MONTHLY_FIXED_SALARY_GOAL} - Salário Fixo`
      : `${formatBRL(recordedCommission)} (Lavagem #${washNumberInMonth} - Comissão Liberada)`;

    return {
      monthKey,
      unidadeMoto: params.unidadeMoto,
      confirmedCountBefore,
      washNumberInMonth,
      goalLimit: MONTHLY_FIXED_SALARY_GOAL,
      isWithinFixedSalaryGoal,
      fullTableCommission,
      recordedCommission,
      operationalLabel,
    };
  }

  // ===========================================================================
  // Criação de OS com Trava Anti-Duplicidade
  // ===========================================================================

  public generateOsId(referenceDate: Date = new Date()): string {
    const now = getBelemNow(referenceDate);
    const dateCompact = now.isoDate.replace(/-/g, '').slice(2); // YYMMDD
    const randomPart = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `EJ-${dateCompact}-${randomPart}`;
  }

  public async prepareBooking(
    input: CreateBookingInput,
    referenceDate: Date = new Date()
  ): Promise<BookingCreationPreview> {
    const baseService = resolveBaseService(input.servico);
    if (!baseService) {
      throw new Error(
        `Serviço inválido: "${input.servico}". Informe um serviço oficial do catálogo Eco Jato.`
      );
    }

    const extraServices: ExtraService[] = [];
    const seenExtras = new Set<string>();
    for (const rawExtra of input.extras || []) {
      const resolved = resolveExtraService(rawExtra);
      if (resolved && !seenExtras.has(resolved.id)) {
        seenExtras.add(resolved.id);
        extraServices.push(resolved);
      }
    }

    const dataIso = normalizeDateToISO(input.data, referenceDate);
    const horario = normalizeSlot(input.horario);
    if (!horario) {
      throw new Error(
        `Horário inválido: "${input.horario}". Horários permitidos: ${STANDARD_SLOTS.join(', ')}.`
      );
    }

    const availability = await this.consultarHorariosDisponiveis(dataIso, referenceDate);
    if (!availability.availableSlots.includes(horario)) {
      const blocked = availability.blockedSlots.find((b) => b.slot === horario);
      throw new Error(
        `O horário ${horario} em ${dataIso} não está disponível (${blocked?.reason || availability.dayBlockedReason || 'indisponível'}).`
      );
    }

    const [activeWashers, agendamentos] = await Promise.all([
      this.getActiveLavadores(),
      this.listAgendamentos(),
    ]);

    const busyMotosInSlot = new Set(
      agendamentos
        .filter(
          (a) =>
            a.Data_Servico === dataIso &&
            a.Horario === horario &&
            !INACTIVE_BOOKING_STATUSES.has(a.Status_OS.toLowerCase()) &&
            !INACTIVE_BOOKING_STATUSES.has(a.Status_Pagamento.toLowerCase())
        )
        .map((a) => a.Unidade_Moto.toUpperCase())
    );

    const requestedMoto = input.unidadeMoto ? input.unidadeMoto.trim().toUpperCase() : '';
    const chosenWasher =
      (requestedMoto &&
        activeWashers.find(
          (w) => w.ID_Moto.toUpperCase() === requestedMoto && !busyMotosInSlot.has(w.ID_Moto.toUpperCase())
        )) ||
      activeWashers.find((w) => !busyMotosInSlot.has(w.ID_Moto.toUpperCase()));

    if (!chosenWasher) {
      throw new Error(`Não há unidade móvel disponível às ${horario} de ${dataIso}.`);
    }

    const extrasTotal = extraServices.reduce((sum, e) => sum + e.price, 0);
    const valorBruto = Math.round((baseService.price + extrasTotal) * 100) / 100;

    let desconto = 0;
    let valorFinal = valorBruto;
    let cupomAplicado = '';

    if (input.cupom && input.cupom.trim()) {
      const couponResult = await this.validarCupom(input.cupom, valorBruto);
      if (!couponResult.valid) {
        throw new Error(couponResult.message);
      }
      desconto = couponResult.valorDesconto;
      valorFinal = couponResult.valorFinal;
      cupomAplicado = couponResult.codigo;
    }

    const commission = await this.calculateCommissionForWash({
      dataServicoIso: dataIso,
      unidadeMoto: chosenWasher.ID_Moto,
      baseService,
      extraServices,
    });

    return {
      baseService,
      extraServices,
      valorBruto,
      desconto,
      valorFinal,
      cupomAplicado,
      dataIso,
      horario,
      washer: chosenWasher,
      commission,
    };
  }

  public async createAgendamento(
    input: CreateBookingInput,
    referenceDate: Date = new Date()
  ): Promise<{
    record: AgendamentoRecord;
    preview: BookingCreationPreview;
    reusedExisting: boolean;
  }> {
    const dataIso = normalizeDateToISO(input.data, referenceDate);
    const horario = normalizeSlot(input.horario);
    if (!horario) {
      throw new Error(`Horário inválido: "${input.horario}".`);
    }

    const cleanNome = String(input.clienteNome || '').trim();
    const cleanEndereco = String(input.endereco || '').trim();
    const cleanVeiculo = String(input.veiculo || '').trim();
    const normalizedWhats = normalizePhoneBR(input.clienteWhats);
    const normalizedPlaca = String(input.placa || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');

    if (cleanNome.length < 2) {
      throw new Error('Informe o nome completo do cliente.');
    }
    if (!normalizedWhats || normalizedWhats.length < 10) {
      throw new Error('Informe um número de WhatsApp válido com DDD.');
    }
    if (cleanEndereco.length < 5) {
      throw new Error('Informe o endereço completo em Belém ou Ananindeua.');
    }
    if (cleanVeiculo.length < 2) {
      throw new Error('Informe o modelo e cor do veículo.');
    }
    if (normalizedPlaca.replace(/[^A-Z0-9]/g, '').length < 6) {
      throw new Error('Informe uma placa de veículo válida (ex.: QVA-4B12).');
    }

    const paymentMode: PaymentMode =
      input.paymentMode === 'antes_servico' || input.paymentMode === 'apos_lavagem'
        ? input.paymentMode
        : 'antecipado';

    return this.withLock(`slot:${dataIso}:${horario}`, async () => {
      // Anti-duplicity FIRST (antes da checagem de novo cliente, para que double-submit de apos_lavagem reutilize a OS!)
      const existingList = await this.listAgendamentos();
      const unpaidStatuses = new Set(['aguardando_pagamento', 'pendente_no_local', 'pos_pago_pendente']);
      const requestedBase = resolveBaseService(input.servico);
      const requestedExtrasKey = (input.extras || [])
        .map((e) => resolveExtraService(e)?.officialName || e.trim())
        .filter(Boolean)
        .map((s) => s.toLowerCase())
        .sort()
        .join('|');
      const requestedCoupon = String(input.cupom || '').trim().toUpperCase();

      const duplicatePending = existingList.find((item) => {
        if (
          item.Data_Servico !== dataIso ||
          item.Horario !== horario ||
          !phonesMatchBR(item.Cliente_Whats, normalizedWhats) ||
          item.Placa.replace(/[^A-Z0-9]/g, '') !== normalizedPlaca.replace(/[^A-Z0-9]/g, '') ||
          !unpaidStatuses.has(item.Status_Pagamento.toLowerCase()) ||
          INACTIVE_BOOKING_STATUSES.has(item.Status_OS.toLowerCase())
        ) {
          return false;
        }
        // Só reaproveita se modalidade, serviço, extras e cupom forem compatíveis
        const itemMode = this.inferPaymentMode(item, null);
        if (itemMode !== paymentMode) return false;
        if (requestedBase && item.Servico.toLowerCase() !== requestedBase.officialName.toLowerCase()) {
          return false;
        }
        const itemExtrasKey = (item.Extras_Adicionais || '')
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
          .sort()
          .join('|');
        if (itemExtrasKey !== requestedExtrasKey) return false;
        if ((item.Cupom_Aplicado || '').trim().toUpperCase() !== requestedCoupon) return false;
        return true;
      });

      if (duplicatePending) {
        const baseService = resolveBaseService(duplicatePending.Servico) || requestedBase;
        if (baseService) {
          const extraServices = duplicatePending.Extras_Adicionais
            ? duplicatePending.Extras_Adicionais.split(',')
                .map((s) => resolveExtraService(s.trim()))
                .filter((e): e is ExtraService => Boolean(e))
            : [];
          const washers = await this.listLavadores();
          const washer =
            washers.find(
              (w) => w.ID_Moto.toUpperCase() === duplicatePending.Unidade_Moto.toUpperCase()
            ) || washers[0];
          const commission = await this.calculateCommissionForWash({
            dataServicoIso: duplicatePending.Data_Servico,
            unidadeMoto: duplicatePending.Unidade_Moto,
            baseService,
            extraServices,
            excludeOsId: duplicatePending.ID_OS,
          });

          return {
            record: duplicatePending,
            preview: {
              baseService,
              extraServices,
              valorBruto: duplicatePending.Valor_Total,
              desconto: 0,
              valorFinal: duplicatePending.Valor_Total,
              cupomAplicado: duplicatePending.Cupom_Aplicado,
              dataIso: duplicatePending.Data_Servico,
              horario: horario,
              washer,
              commission,
            },
            reusedExisting: true,
          };
        }
      }

      const settings = await this.getOperationalSettings();
      if (paymentMode === 'antes_servico' && !settings.allowBookingWithoutPrepayment) {
        throw new Error(
          'O agendamento sem pagamento antecipado está desativado no momento. Escolha pagar via Pix agora.'
        );
      }
      if (paymentMode === 'apos_lavagem') {
        if (!settings.allowPostpaidForNewCustomers) {
          throw new Error(
            'O pagamento após a lavagem está desativado no momento. Escolha "Pagar antes de iniciar" ou "Pagar agora via Pix".'
          );
        }
        const eligibleNewCustomer = await this.isNewCustomerPhone(normalizedWhats);
        if (!eligibleNewCustomer) {
          throw new Error(
            'O pagamento após a lavagem é exclusivo para a 1ª lavagem de novos clientes. Você pode agendar sem pagar agora e receber o Pix antes de iniciar!'
          );
        }
      }

      const preview = await this.prepareBooking(input, referenceDate);
      const nowBelem = getBelemNow(referenceDate);

      const initialPaymentStatus =
        paymentMode === 'apos_lavagem'
          ? 'pos_pago_pendente'
          : paymentMode === 'antes_servico'
            ? 'pendente_no_local'
            : 'aguardando_pagamento';
      const initialOsStatus =
        paymentMode === 'antecipado' ? 'aguardando_pagamento' : 'confirmado';

      const record: AgendamentoRecord = {
        ID_OS: this.generateOsId(referenceDate),
        Data_Criacao: nowBelem.isoDateTime,
        Data_Servico: preview.dataIso,
        Horario: preview.horario,
        Cliente_Nome: cleanNome,
        Cliente_Whats: normalizedWhats,
        Endereco: cleanEndereco,
        Veiculo: cleanVeiculo,
        Placa: normalizedPlaca,
        Servico: preview.baseService.officialName,
        Valor_Total: preview.valorFinal,
        Status_Pagamento: initialPaymentStatus,
        Unidade_Moto: preview.washer.ID_Moto,
        Comissao_Lavador: paymentMode === 'antecipado' ? preview.commission.recordedCommission : 0,
        Status_OS: initialOsStatus,
        MP_Payment_ID: input.mpPaymentId || '',
        Cupom_Aplicado: preview.cupomAplicado,
        Extras_Adicionais: preview.extraServices.map((e) => e.officialName).join(', '),
      };

      await this.appendAgendamento(record);
      await this.setOsPaymentMeta(record.ID_OS, { paymentMode });
      return { record, preview, reusedExisting: false };
    });
  }

  private async appendAgendamento(record: AgendamentoRecord): Promise<void> {
    if (this.useDemoStorage) {
      const db = this.loadDemoDb();
      record.rowNumber = db.agendamentos.length + 2;
      db.agendamentos.push(record);
      this.saveDemoDb(db);
      return;
    }

    const client = this.getGoogleSheetsClient();
    await client.spreadsheets.values.append({
      spreadsheetId: env.google.sheetId,
      range: `${SHEET_TABS.AGENDAMENTOS}!A:R`,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: [agendamentoToRow(record)],
      },
    });
    this.invalidateSheetCache('agendamentos');
  }

  public async updateAgendamento(
    idOs: string,
    patch: Partial<Omit<AgendamentoRecord, 'ID_OS' | 'rowNumber'>>
  ): Promise<AgendamentoRecord> {
    return this.updateAgendamentoWith(idOs, () => patch);
  }

  public async updateAgendamentoWith(
    idOs: string,
    buildPatch: (
      current: AgendamentoRecord
    ) => Partial<Omit<AgendamentoRecord, 'ID_OS' | 'rowNumber'>>
  ): Promise<AgendamentoRecord> {
    const cleanId = String(idOs || '').trim().toUpperCase();
    return this.withLock(`os:${cleanId}`, async () => {
      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        const idx = db.agendamentos.findIndex((a) => a.ID_OS.toUpperCase() === cleanId);
        if (idx === -1) {
          throw new Error(`OS ${idOs} não encontrada.`);
        }
        const current = db.agendamentos[idx];
        const patch = buildPatch({ ...current });
        const updated: AgendamentoRecord = {
          ...current,
          ...patch,
          ID_OS: current.ID_OS,
          rowNumber: idx + 2,
        };
        const nextAgendamentos = [...db.agendamentos];
        nextAgendamentos[idx] = updated;
        this.saveDemoDb({ ...db, agendamentos: nextAgendamentos });
        return updated;
      }

      const list = await this.listAgendamentos();
      const existing = list.find((a) => a.ID_OS.toUpperCase() === cleanId);
      if (!existing || !existing.rowNumber) {
        throw new Error(`OS ${idOs} não encontrada na planilha.`);
      }

      const patch = buildPatch({ ...existing });
      const updated: AgendamentoRecord = {
        ...existing,
        ...patch,
        ID_OS: existing.ID_OS,
      };

      const client = this.getGoogleSheetsClient();
      await client.spreadsheets.values.update({
        spreadsheetId: env.google.sheetId,
        range: `${SHEET_TABS.AGENDAMENTOS}!A${existing.rowNumber}:R${existing.rowNumber}`,
        valueInputOption: 'USER_ENTERED',
        requestBody: {
          values: [agendamentoToRow(updated)],
        },
      });
      this.invalidateSheetCache('agendamentos');

      return updated;
    });
  }

  /**
   * Atomically confirms a booking payment (anti-duplicity guard).
   * Returns { alreadyConfirmed: true } if the payment was already processed or OS is inactive.
   */
  public async confirmBookingPayment(params: {
    idOs?: string;
    mpPaymentId?: string;
  }): Promise<{
    alreadyConfirmed: boolean;
    wasAlreadyScheduled: boolean;
    latePaymentOnInactive?: boolean;
    record: AgendamentoRecord;
    commission: CommissionCalculation;
    washer: LavadorRecord;
  }> {
    const all = await this.listAgendamentos();
    const target = all.find(
      (a) =>
        (params.idOs && a.ID_OS.toUpperCase() === params.idOs.toUpperCase()) ||
        (params.mpPaymentId && a.MP_Payment_ID === String(params.mpPaymentId))
    );

    if (!target) {
      throw new Error(
        `Agendamento não localizado para confirmação (OS=${params.idOs || '-'}, MP=${params.mpPaymentId || '-'}).`
      );
    }

    const cycleKey = getBillingCycleKeyForDate(target.Data_Servico || getBelemNow().isoDate);
    return this.withLock(`confirm-cycle:${target.Unidade_Moto.toUpperCase()}:${cycleKey}`, async () => {
      // Re-read inside lock to guarantee idempotency & Meta 50 accuracy
      const freshList = await this.listAgendamentos();
      const current = freshList.find((a) => a.ID_OS === target.ID_OS);
      if (!current) {
        throw new Error(`OS ${target.ID_OS} não encontrada.`);
      }

      const baseService = resolveBaseService(current.Servico);
      if (!baseService) {
        throw new Error(`Serviço não reconhecido na OS ${current.ID_OS}: ${current.Servico}`);
      }

      // Exclui extras de campo já pagos via washerExtraCharges (evita comissão duplicada!)
      const paidFieldExtras = (await this.listWasherExtraCharges({ osCode: current.ID_OS })).filter(
        (c) => c.statusPagamento === 'pago'
      );
      const paidFieldExtraNames = new Set(
        paidFieldExtras.flatMap((c) => c.extras.map((n) => n.trim().toLowerCase()))
      );

      const extraServices = current.Extras_Adicionais
        ? current.Extras_Adicionais.split(',')
            .map((name) => name.trim())
            .filter((name) => Boolean(name) && !paidFieldExtraNames.has(name.toLowerCase()))
            .map((name) => resolveExtraService(name))
            .filter((e): e is ExtraService => Boolean(e))
        : [];

      const washers = await this.listLavadores();
      const washer =
        washers.find((w) => w.ID_Moto.toUpperCase() === current.Unidade_Moto.toUpperCase()) ||
        washers[0];

      const payLower = current.Status_Pagamento.toLowerCase();
      const osLower = current.Status_OS.toLowerCase();
      const alreadyConfirmed = payLower === 'pago' || payLower === 'approved';
      const isInactive =
        INACTIVE_BOOKING_STATUSES.has(osLower) || INACTIVE_BOOKING_STATUSES.has(payLower);
      const wasAlreadyScheduled = osLower !== 'aguardando_pagamento';

      const commission = await this.calculateCommissionForWash({
        dataServicoIso: current.Data_Servico,
        unidadeMoto: current.Unidade_Moto,
        baseService,
        extraServices,
        excludeOsId: current.ID_OS,
      });

      if (alreadyConfirmed) {
        return {
          alreadyConfirmed: true,
          wasAlreadyScheduled,
          record: current,
          commission,
          washer,
        };
      }

      // NUNCA ressuscitar OS cancelada/expirada em caso de Pix pago tardiamente (evita overbooking!)
      if (isInactive) {
        await this.setOsPaymentMeta(current.ID_OS, {
          latePaymentAlertAt: getBelemNow().isoDateTime,
        });
        console.error(
          `[SheetsService] ALERTA: Pagamento Pix (${params.mpPaymentId || '-'}) recebido para OS inativa ${current.ID_OS} (Status_OS=${current.Status_OS}). Requer estorno ou reagendamento manual.`
        );
        return {
          alreadyConfirmed: true,
          wasAlreadyScheduled: false,
          latePaymentOnInactive: true,
          record: current,
          commission,
          washer,
        };
      }

      // Se a OS já está em deslocamento ou concluída (pós-pago / no local), preserva Status_OS!
      const nextOsStatus =
        osLower === 'em_deslocamento' || osLower === 'concluido'
          ? current.Status_OS
          : 'confirmado';

      const updated = await this.updateAgendamento(current.ID_OS, {
        Status_Pagamento: 'pago',
        Status_OS: nextOsStatus,
        Comissao_Lavador: commission.recordedCommission,
        MP_Payment_ID: params.mpPaymentId ? String(params.mpPaymentId) : current.MP_Payment_ID,
      });

      return {
        alreadyConfirmed: false,
        wasAlreadyScheduled,
        record: updated,
        commission,
        washer,
      };
    });
  }

  public async findAgendamentoByOsCode(osCode: string): Promise<AgendamentoRecord | null> {
    const query = String(osCode || '').trim().toUpperCase();
    if (!query) return null;
    const all = await this.listAgendamentos();
    return all.find((a) => a.ID_OS.toUpperCase() === query) || null;
  }

  public async findAgendamentoByOsOrPhone(
    osCodeOrPhone: string
  ): Promise<AgendamentoRecord | null> {
    const query = String(osCodeOrPhone || '').trim();
    if (!query) return null;

    const all = await this.listAgendamentos();

    // Direct OS code match
    const byOs = all.find((a) => a.ID_OS.toUpperCase() === query.toUpperCase());
    if (byOs) return byOs;

    // Phone number match (return most recent appointment for that customer)
    const normalizedPhone = normalizePhoneBR(query);
    if (!normalizedPhone) return null;

    const matches = all.filter((a) => phonesMatchBR(a.Cliente_Whats, normalizedPhone));

    if (matches.length === 0) return null;
    return matches[matches.length - 1];
  }

  public async findCustomerProfileByPhone(phoneRaw: string): Promise<CustomerProfile | null> {
    const normalizedPhone = normalizePhoneBR(phoneRaw);
    if (!normalizedPhone) return null;

    const all = await this.listAgendamentos();
    const matches = all.filter((a) => phonesMatchBR(a.Cliente_Whats, normalizedPhone));
    if (matches.length === 0) return null;

    // Newest first (by order of append / Data_Criacao)
    const newestFirst = [...matches].reverse();
    const latest = newestFirst[0];

    const seenPlates = new Set<string>();
    const veiculos: CustomerVehicle[] = [];
    for (const item of newestFirst) {
      const placaClean = String(item.Placa || '').trim().toUpperCase();
      const veiculoClean = String(item.Veiculo || '').trim();
      if (!veiculoClean && !placaClean) continue;
      const dedupKey = placaClean.replace(/[^A-Z0-9]/g, '') || veiculoClean.toLowerCase();
      if (seenPlates.has(dedupKey)) continue;
      seenPlates.add(dedupKey);
      veiculos.push({ veiculo: veiculoClean, placa: placaClean });
    }

    const confirmed = matches.filter((a) => this.isConfirmedForMonthlyGoal(a));
    let ultimaLavagem = '';
    for (const item of confirmed) {
      if (item.Data_Servico && item.Data_Servico > ultimaLavagem) {
        ultimaLavagem = item.Data_Servico;
      }
    }

    return {
      clienteWhats: normalizePhoneBR(latest.Cliente_Whats) || normalizedPhone,
      clienteNome: latest.Cliente_Nome,
      endereco: latest.Endereco,
      veiculos,
      ultimoServico: latest.Servico || undefined,
      ultimaLavagem: ultimaLavagem || undefined,
      totalAgendamentos: matches.length,
      lavagensConfirmadas: confirmed.length,
    };
  }

  public async findLavadorByMotoIdExact(motoId: string): Promise<LavadorRecord | null> {
    const clean = String(motoId || '').trim().toUpperCase();
    if (!clean) return null;
    const washers = await this.listLavadores();
    return washers.find((w) => w.ID_Moto.toUpperCase() === clean) || null;
  }

  public async findLavadorByMotoId(motoId: string): Promise<LavadorRecord> {
    const exact = await this.findLavadorByMotoIdExact(motoId);
    if (exact) return exact;
    const washers = await this.listLavadores();
    return washers[0];
  }

  public async findLavadorByPhone(phoneRaw: string): Promise<LavadorRecord | null> {
    const cleaned = normalizePhoneBR(phoneRaw);
    if (!cleaned) return null;
    const washers = await this.listLavadores();
    const activeMatch = washers.find(
      (w) => w.Status === 'ativo' && w.Telefone && phonesMatchBR(w.Telefone, cleaned)
    );
    return activeMatch || null;
  }

  // ===========================================================================
  // Fotos Antes/Depois (4 antes + 4 depois obrigatórias para concluir OS)
  // ===========================================================================

  private sanitizePathSegment(value: string): string {
    const cleaned = String(value || '')
      .trim()
      .replace(/[^A-Za-z0-9._-]/g, '');
    if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
      return '';
    }
    return cleaned;
  }

  public async listOsPhotos(osCode?: string): Promise<OsPhotoRecord[]> {
    const db = this.loadDemoDb();
    const all = db.osPhotos || [];
    if (!osCode) return [...all];
    const upper = osCode.trim().toUpperCase();
    return all.filter((p) => p.osCode.toUpperCase() === upper);
  }

  public async getOsPhotoSummary(osCode: string): Promise<OsPhotoSummary> {
    const photos = await this.listOsPhotos(osCode);
    const beforeCount = photos.filter((p) => p.stage === 'before').length;
    const afterCount = photos.filter((p) => p.stage === 'after').length;
    return {
      osCode: osCode.trim().toUpperCase(),
      beforeCount,
      afterCount,
      requiredPerStage: REQUIRED_PHOTOS_PER_STAGE,
      readyToComplete:
        beforeCount >= REQUIRED_PHOTOS_PER_STAGE && afterCount >= REQUIRED_PHOTOS_PER_STAGE,
      photos,
    };
  }

  public async saveOsPhoto(params: {
    osCode: string;
    stage: OsPhotoStage;
    buffer: Buffer;
    mimeType: string;
    uploadedByMoto: string;
  }): Promise<{ photo: OsPhotoRecord; summary: OsPhotoSummary }> {
    const safeOs = this.sanitizePathSegment(params.osCode.toUpperCase());
    if (!safeOs) {
      throw new Error('Código da OS inválido para salvar foto.');
    }

    const stage: OsPhotoStage = params.stage === 'after' ? 'after' : 'before';
    const ext =
      params.mimeType.includes('png')
        ? 'png'
        : params.mimeType.includes('webp')
          ? 'webp'
          : 'jpg';
    const photoId = `PH-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const filename = `${stage}-${Date.now()}-${photoId}.${ext}`;

    return this.withLock(`photos:${safeOs}`, async () => {
      const dbExisting = this.loadDemoDb();
      const existingStageCount = (dbExisting.osPhotos || []).filter(
        (p) => p.osCode.toUpperCase() === safeOs && p.stage === stage
      ).length;
      if (existingStageCount >= 8) {
        throw new Error(
          `Limite máximo de 8 fotos na etapa "${stage === 'before' ? 'antes' : 'depois'}" atingido para a OS ${safeOs}.`
        );
      }

      const osDir = path.join(this.getPhotosRootDir(), safeOs);
      if (!fs.existsSync(osDir)) {
        fs.mkdirSync(osDir, { recursive: true });
      }
      const filePath = path.join(osDir, filename);
      fs.writeFileSync(filePath, params.buffer);

      const record: OsPhotoRecord = {
        id: photoId,
        osCode: safeOs,
        stage,
        filename,
        mimeType: params.mimeType,
        sizeBytes: params.buffer.length,
        uploadedAt: getBelemNow().isoDateTime,
        uploadedByMoto: params.uploadedByMoto,
      };

      const db = this.loadDemoDb();
      db.osPhotos = [...(db.osPhotos || []), record];
      this.saveDemoDb(db);

      const summary = await this.getOsPhotoSummary(safeOs);
      return { photo: record, summary };
    });
  }

  public async deleteOsPhoto(
    osCode: string,
    photoId: string
  ): Promise<{ deleted: boolean; summary: OsPhotoSummary }> {
    const safeOs = this.sanitizePathSegment(osCode.toUpperCase());
    return this.withLock(`photos:${safeOs}`, async () => {
      const db = this.loadDemoDb();
      const all = db.osPhotos || [];
      const target = all.find(
        (p) => p.osCode.toUpperCase() === safeOs && p.id === photoId
      );
      if (!target) {
        return { deleted: false, summary: await this.getOsPhotoSummary(safeOs) };
      }

      const filePath = this.getPhotoFilePath(safeOs, target.filename);
      if (filePath && fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // Ignore disk delete errors
        }
      }

      db.osPhotos = all.filter((p) => p.id !== photoId);
      this.saveDemoDb(db);

      return { deleted: true, summary: await this.getOsPhotoSummary(safeOs) };
    });
  }

  public getPhotoFilePath(osCode: string, filename: string): string | null {
    const safeOs = this.sanitizePathSegment(osCode.toUpperCase());
    const safeFile = path.basename(String(filename || '').trim());
    if (!safeOs || !safeFile || safeFile !== this.sanitizePathSegment(safeFile)) {
      return null;
    }
    const root = path.resolve(this.getPhotosRootDir());
    const candidate = path.resolve(root, safeOs, safeFile);
    if (!candidate.startsWith(root + path.sep)) {
      return null;
    }
    return fs.existsSync(candidate) ? candidate : null;
  }

  // ===========================================================================
  // Serviços Extras Vendidos em Campo (Comissão Imediata + Link Pix)
  // ===========================================================================

  public generateExtraChargeId(referenceDate: Date = new Date()): string {
    const now = getBelemNow(referenceDate);
    const dateCompact = now.isoDate.replace(/-/g, '').slice(2); // YYMMDD
    const randomPart = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `EXT-${dateCompact}-${randomPart}`;
  }

  public async createWasherExtraCharge(
    input: {
      id?: string;
      osCode: string;
      unidadeMoto: string;
      clienteNome: string;
      clienteWhats: string;
      dataServico: string;
      extras: ExtraService[];
      mpPaymentId: string;
      pixCopiaCola: string;
      qrCodeBase64: string;
      pixExpiresAt?: string;
      pixAttempt?: number;
    },
    referenceDate: Date = new Date()
  ): Promise<WasherExtraChargeRecord> {
    if (!input.extras || input.extras.length === 0) {
      throw new Error('Selecione pelo menos um serviço extra.');
    }

    const id = (input.id || this.generateExtraChargeId(referenceDate)).trim().toUpperCase();
    const valorTotal =
      Math.round(input.extras.reduce((sum, e) => sum + e.price, 0) * 100) / 100;
    const comissaoLavador =
      Math.round(input.extras.reduce((sum, e) => sum + e.commission, 0) * 100) / 100;
    const nowBelem = getBelemNow(referenceDate);
    const dataServico = input.dataServico || nowBelem.isoDate;

    const record: WasherExtraChargeRecord = {
      id,
      osCode: input.osCode.trim().toUpperCase(),
      unidadeMoto: input.unidadeMoto.trim().toUpperCase(),
      clienteNome: input.clienteNome.trim(),
      clienteWhats: normalizePhoneBR(input.clienteWhats),
      dataServico,
      cycleKey: getBillingCycleKeyForDate(dataServico),
      extras: input.extras.map((e) => e.officialName),
      valorTotal,
      comissaoLavador,
      statusPagamento: 'aguardando_pagamento',
      mpPaymentId: String(input.mpPaymentId || '').trim(),
      pixCopiaCola: input.pixCopiaCola,
      qrCodeBase64: input.qrCodeBase64,
      pixExpiresAt: input.pixExpiresAt,
      pixAttempt: input.pixAttempt || 1,
      createdAt: nowBelem.isoDateTime,
    };

    return this.withLock('extras:collection', async () => {
      const db = this.loadDemoDb();
      const nextCharges = [...(db.washerExtraCharges || []), record];
      this.saveDemoDb({ ...db, washerExtraCharges: nextCharges });
      return record;
    });
  }

  public async updateWasherExtraChargePix(params: {
    extraId: string;
    mpPaymentId: string;
    pixCopiaCola: string;
    qrCodeBase64: string;
    pixExpiresAt: string;
    pixAttempt: number;
  }): Promise<WasherExtraChargeRecord> {
    const cleanId = params.extraId.trim().toUpperCase();
    return this.withLock('extras:collection', async () => {
      const db = this.loadDemoDb();
      const charges = [...(db.washerExtraCharges || [])];
      const idx = charges.findIndex((e) => e.id.toUpperCase() === cleanId);
      if (idx === -1) {
        throw new Error(`Cobrança extra ${cleanId} não encontrada.`);
      }
      const updated: WasherExtraChargeRecord = {
        ...charges[idx],
        mpPaymentId: params.mpPaymentId,
        pixCopiaCola: params.pixCopiaCola,
        qrCodeBase64: params.qrCodeBase64,
        pixExpiresAt: params.pixExpiresAt,
        pixAttempt: params.pixAttempt,
      };
      charges[idx] = updated;
      this.saveDemoDb({ ...db, washerExtraCharges: charges });
      return updated;
    });
  }

  public async listWasherExtraCharges(filter?: {
    osCode?: string;
    unidadeMoto?: string;
    cycleKey?: string;
    statusPagamento?: string;
  }): Promise<WasherExtraChargeRecord[]> {
    const db = this.loadDemoDb();
    let list = [...(db.washerExtraCharges || [])];
    if (filter?.osCode) {
      const target = filter.osCode.trim().toUpperCase();
      list = list.filter((e) => e.osCode.toUpperCase() === target);
    }
    if (filter?.unidadeMoto) {
      const moto = filter.unidadeMoto.trim().toUpperCase();
      list = list.filter((e) => e.unidadeMoto.toUpperCase() === moto);
    }
    if (filter?.cycleKey) {
      list = list.filter((e) => e.cycleKey === filter.cycleKey);
    }
    if (filter?.statusPagamento) {
      const st = filter.statusPagamento.trim().toLowerCase();
      list = list.filter((e) => e.statusPagamento.toLowerCase() === st);
    }
    return list;
  }

  public async getWasherExtraChargeById(extraId: string): Promise<WasherExtraChargeRecord | null> {
    const clean = String(extraId || '').trim().toUpperCase();
    if (!clean) return null;
    const all = await this.listWasherExtraCharges();
    return all.find((e) => e.id.toUpperCase() === clean) || null;
  }

  public async findWasherExtraChargeByPaymentId(
    mpPaymentId: string
  ): Promise<WasherExtraChargeRecord | null> {
    const clean = String(mpPaymentId || '').trim();
    if (!clean) return null;
    const all = await this.listWasherExtraCharges();
    return all.find((e) => e.mpPaymentId === clean) || null;
  }

  public async confirmWasherExtraChargePayment(
    params: { extraId?: string; mpPaymentId?: string },
    referenceDate: Date = new Date()
  ): Promise<{
    alreadyConfirmed: boolean;
    extraCharge: WasherExtraChargeRecord;
    record: AgendamentoRecord;
    washer: LavadorRecord;
  }> {
    const all = await this.listWasherExtraCharges();
    const target = all.find(
      (e) =>
        (params.extraId && e.id.toUpperCase() === params.extraId.trim().toUpperCase()) ||
        (params.mpPaymentId && e.mpPaymentId === String(params.mpPaymentId))
    );
    if (!target) {
      throw new Error(
        `Cobrança extra não localizada (ID=${params.extraId || '-'}, MP=${params.mpPaymentId || '-'}).`
      );
    }

    const tx = await this.withLock('extras:collection', async () => {
      const db = this.loadDemoDb();
      const charges = [...(db.washerExtraCharges || [])];
      const idx = charges.findIndex((e) => e.id === target.id);
      if (idx === -1) {
        throw new Error(`Cobrança extra ${target.id} não encontrada.`);
      }
      const current = charges[idx];
      if (current.statusPagamento === 'pago') {
        return { alreadyConfirmed: true as const, extraCharge: current };
      }

      const paidCharge: WasherExtraChargeRecord = {
        ...current,
        statusPagamento: 'pago',
        mpPaymentId: params.mpPaymentId ? String(params.mpPaymentId) : current.mpPaymentId,
        paidAt: getBelemNow(referenceDate).isoDateTime,
      };
      charges[idx] = paidCharge;
      this.saveDemoDb({ ...db, washerExtraCharges: charges });
      return { alreadyConfirmed: false as const, extraCharge: paidCharge };
    });

    const washer = await this.findLavadorByMotoId(tx.extraCharge.unidadeMoto);

    if (tx.alreadyConfirmed) {
      const osRecord = await this.findAgendamentoByOsCode(tx.extraCharge.osCode);
      if (!osRecord) {
        throw new Error(
          `OS ${tx.extraCharge.osCode} vinculada ao extra ${tx.extraCharge.id} não encontrada.`
        );
      }
      return {
        alreadyConfirmed: true,
        extraCharge: tx.extraCharge,
        record: osRecord,
        washer,
      };
    }

    // Atualiza OS atomicamente dentro do lock da OS (sem sobrescrever extras pagos em paralelo!)
    const updatedOs = await this.updateAgendamentoWith(tx.extraCharge.osCode, (freshOs) => {
      const existingExtras = freshOs.Extras_Adicionais
        ? freshOs.Extras_Adicionais.split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const mergedExtras = [...existingExtras];
      for (const extraName of tx.extraCharge.extras) {
        if (!mergedExtras.some((e) => e.toLowerCase() === extraName.toLowerCase())) {
          mergedExtras.push(extraName);
        }
      }
      return {
        Extras_Adicionais: mergedExtras.join(', '),
        Valor_Total:
          Math.round(((freshOs.Valor_Total || 0) + tx.extraCharge.valorTotal) * 100) / 100,
      };
    });

    return {
      alreadyConfirmed: false,
      extraCharge: tx.extraCharge,
      record: updatedOs,
      washer,
    };
  }

  // ===========================================================================
  // Configurações Operacionais (Pagamento sem antecipação & Pós-pago novos clientes)
  // ===========================================================================

  public async getOperationalSettings(): Promise<OperationalSettings> {
    const db = this.loadDemoDb();
    return {
      ...DEFAULT_OPERATIONAL_SETTINGS,
      ...(db.settings || {}),
    };
  }

  public async updateOperationalSettings(
    patch: Partial<OperationalSettings>
  ): Promise<OperationalSettings> {
    return this.withLock('settings:operational', async () => {
      const db = this.loadDemoDb();
      const next: OperationalSettings = {
        ...DEFAULT_OPERATIONAL_SETTINGS,
        ...(db.settings || {}),
        ...(typeof patch.allowBookingWithoutPrepayment === 'boolean'
          ? { allowBookingWithoutPrepayment: patch.allowBookingWithoutPrepayment }
          : {}),
        ...(typeof patch.allowPostpaidForNewCustomers === 'boolean'
          ? { allowPostpaidForNewCustomers: patch.allowPostpaidForNewCustomers }
          : {}),
        ...(typeof patch.autoChargeOnEnRoute === 'boolean'
          ? { autoChargeOnEnRoute: patch.autoChargeOnEnRoute }
          : {}),
      };
      db.settings = next;
      this.saveDemoDb(db);
      return next;
    });
  }

  public async getOsPaymentMeta(osCode: string): Promise<OsPaymentMeta | null> {
    const db = this.loadDemoDb();
    const key = osCode.trim().toUpperCase();
    return db.osPaymentMeta?.[key] || null;
  }

  public async setOsPaymentMeta(
    osCode: string,
    patch: Partial<OsPaymentMeta>
  ): Promise<OsPaymentMeta> {
    const key = osCode.trim().toUpperCase();
    return this.withLock(`osmeta:${key}`, async () => {
      const db = this.loadDemoDb();
      const existing = db.osPaymentMeta?.[key] || { paymentMode: 'antecipado' as PaymentMode };
      const updated: OsPaymentMeta = {
        ...existing,
        ...patch,
      };
      db.osPaymentMeta = {
        ...(db.osPaymentMeta || {}),
        [key]: updated,
      };
      this.saveDemoDb(db);
      return updated;
    });
  }

  public inferPaymentMode(
    record: AgendamentoRecord,
    meta?: OsPaymentMeta | null
  ): PaymentMode {
    if (meta?.paymentMode) return meta.paymentMode;
    const pay = (record.Status_Pagamento || '').toLowerCase();
    if (pay === 'pos_pago_pendente') return 'apos_lavagem';
    if (pay === 'pendente_no_local') return 'antes_servico';
    return 'antecipado';
  }

  /**
   * Retorna true se o telefone pertence a um cliente NOVO (nenhuma lavagem anterior paga/confirmada/concluída).
   */
  public async isNewCustomerPhone(phoneRaw: string): Promise<boolean> {
    const cleaned = normalizePhoneBR(phoneRaw);
    if (!cleaned) return true;
    const all = await this.listAgendamentos();
    const hasPriorActiveOrPaid = all.some((a) => {
      if (!phonesMatchBR(a.Cliente_Whats, cleaned)) return false;
      const osLower = (a.Status_OS || '').toLowerCase();
      const payLower = (a.Status_Pagamento || '').toLowerCase();
      if (INACTIVE_BOOKING_STATUSES.has(osLower) || INACTIVE_BOOKING_STATUSES.has(payLower)) {
        return false;
      }
      return (
        payLower === 'pago' ||
        payLower === 'approved' ||
        osLower === 'confirmado' ||
        osLower === 'em_deslocamento' ||
        osLower === 'concluido'
      );
    });
    return !hasPriorActiveOrPaid;
  }

  public async getPaidFieldExtrasTotal(osCode: string): Promise<number> {
    const charges = await this.listWasherExtraCharges({ osCode });
    const paid = charges.filter((c) => c.statusPagamento === 'pago');
    return Math.round(paid.reduce((sum, c) => sum + (c.valorTotal || 0), 0) * 100) / 100;
  }

  /**
   * Valor restante a cobrar no Pix da OS base, descontando extras de campo que já foram pagos separadamente.
   * Impede cobrança dupla quando o lavador vende um extra em campo antes do cliente pagar a OS pós-paga/no local.
   */
  public async getRemainingOsChargeAmount(record: AgendamentoRecord): Promise<number> {
    const paidExtras = await this.getPaidFieldExtrasTotal(record.ID_OS);
    const remaining = Math.round(((record.Valor_Total || 0) - paidExtras) * 100) / 100;
    return Math.max(1, remaining);
  }

  // ===========================================================================
  // Controle Idempotente do Resumo Diário (07:50 Belém) — por Lavador
  // ===========================================================================

  public async getLastDailyBriefingDate(): Promise<string> {
    return this.loadDemoDb().lastDailyBriefingDate || '';
  }

  public async setLastDailyBriefingDate(isoDate: string): Promise<void> {
    await this.withLock('scheduler:daily-briefing', async () => {
      const db = this.loadDemoDb();
      db.lastDailyBriefingDate = isoDate;
      this.saveDemoDb(db);
    });
  }

  public async getDailyBriefingWasherState(
    idMoto: string,
    isoDate: string
  ): Promise<DailyBriefingWasherState | null> {
    const db = this.loadDemoDb();
    const key = `${idMoto.trim().toUpperCase()}:${isoDate}`;
    return db.dailyBriefingByWasher?.[key] || null;
  }

  public async recordDailyBriefingWasherAttempt(params: {
    idMoto: string;
    isoDate: string;
    status: 'sent' | 'failed';
    error?: string;
    forceAttempts?: number;
  }): Promise<DailyBriefingWasherState> {
    return this.withLock('scheduler:daily-briefing', async () => {
      const db = this.loadDemoDb();
      const map = { ...(db.dailyBriefingByWasher || {}) };
      const key = `${params.idMoto.trim().toUpperCase()}:${params.isoDate}`;
      const prev = map[key];
      const next: DailyBriefingWasherState = {
        date: params.isoDate,
        status: params.status,
        attempts:
          typeof params.forceAttempts === 'number'
            ? Math.max((prev?.attempts || 0) + 1, params.forceAttempts)
            : (prev?.attempts || 0) + 1,
        lastError: params.error,
        updatedAt: getBelemNow().isoDateTime,
      };
      map[key] = next;
      // Limpa entradas mais antigas ordenando por DATA (nunca por chave alfabética!)
      const cutoffDate = addDaysToIsoDate(params.isoDate, -14);
      for (const k of Object.keys(map)) {
        if ((map[k]?.date || '') < cutoffDate) {
          delete map[k];
        }
      }
      const remainingKeys = Object.keys(map);
      if (remainingKeys.length > 120) {
        remainingKeys
          .sort((a, b) => (map[a]?.date || '').localeCompare(map[b]?.date || ''))
          .slice(0, remainingKeys.length - 80)
          .forEach((k) => delete map[k]);
      }
      this.saveDemoDb({ ...db, dailyBriefingByWasher: map });
      return next;
    });
  }

  // ===========================================================================
  // Relatório do Ciclo Mensal do Lavador (Fecha no Último Dia Útil)
  // ===========================================================================

  public async getWasherCycleReport(
    idMoto: string,
    cycleKeyInput?: string,
    referenceDate: Date = new Date()
  ): Promise<WasherCycleReport> {
    const cycle = getBillingCycleRange(cycleKeyInput, referenceDate);
    const [washerExact, allBookings, allPhotos, allExtraCharges] = await Promise.all([
      this.findLavadorByMotoIdExact(idMoto),
      this.listAgendamentos(),
      this.listOsPhotos(),
      this.listWasherExtraCharges({ unidadeMoto: idMoto }),
    ]);
    if (!washerExact) {
      throw new Error(`Lavador ${idMoto} não encontrado.`);
    }
    const washer = washerExact;

    const cycleBookings = allBookings
      .filter(
        (a) =>
          a.Unidade_Moto.toUpperCase() === washer.ID_Moto.toUpperCase() &&
          a.Data_Servico &&
          getBillingCycleKeyForDate(a.Data_Servico) === cycle.cycleKey &&
          !INACTIVE_BOOKING_STATUSES.has(a.Status_OS.toLowerCase()) &&
          !INACTIVE_BOOKING_STATUSES.has(a.Status_Pagamento.toLowerCase())
      )
      .sort((a, b) =>
        a.Data_Servico === b.Data_Servico
          ? a.Horario.localeCompare(b.Horario)
          : b.Data_Servico.localeCompare(a.Data_Servico)
      );

    const confirmedBookings = cycleBookings.filter((a) => this.isConfirmedForMonthlyGoal(a));
    const completedWashesCount = confirmedBookings.filter(
      (a) => a.Status_OS.toLowerCase() === 'concluido'
    ).length;

    const washBaseCommissionTotal =
      Math.round(
        confirmedBookings.reduce((sum, a) => sum + (a.Comissao_Lavador || 0), 0) * 100
      ) / 100;

    const cycleExtraCharges = allExtraCharges
      .filter((e) => e.cycleKey === cycle.cycleKey)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const paidExtras = cycleExtraCharges.filter((e) => e.statusPagamento === 'pago');
    const fieldExtrasCommissionTotal =
      Math.round(paidExtras.reduce((sum, e) => sum + (e.comissaoLavador || 0), 0) * 100) / 100;
    const fieldExtrasRevenueTotal =
      Math.round(paidExtras.reduce((sum, e) => sum + (e.valorTotal || 0), 0) * 100) / 100;

    const totalCommissionToReceive =
      Math.round((washBaseCommissionTotal + fieldExtrasCommissionTotal) * 100) / 100;

    const enrichedBookings: WasherCycleBookingItem[] = cycleBookings.map((b) => {
      const photos = allPhotos.filter((p) => p.osCode.toUpperCase() === b.ID_OS.toUpperCase());
      const beforePhotosCount = photos.filter((p) => p.stage === 'before').length;
      const afterPhotosCount = photos.filter((p) => p.stage === 'after').length;
      const fieldExtras = cycleExtraCharges.filter(
        (e) => e.osCode.toUpperCase() === b.ID_OS.toUpperCase()
      );
      return {
        ...b,
        beforePhotosCount,
        afterPhotosCount,
        readyToComplete:
          beforePhotosCount >= REQUIRED_PHOTOS_PER_STAGE &&
          afterPhotosCount >= REQUIRED_PHOTOS_PER_STAGE,
        fieldExtras,
      };
    });

    return {
      washer,
      cycle,
      confirmedWashesCount: confirmedBookings.length,
      completedWashesCount,
      goalLimit: MONTHLY_FIXED_SALARY_GOAL,
      progressPercent: Math.min(
        100,
        Math.round((confirmedBookings.length / MONTHLY_FIXED_SALARY_GOAL) * 100)
      ),
      isWithinFixedSalaryGoal: confirmedBookings.length < MONTHLY_FIXED_SALARY_GOAL,
      washBaseCommissionTotal,
      fieldExtrasCommissionTotal,
      fieldExtrasRevenueTotal,
      fieldExtrasPaidCount: paidExtras.length,
      totalCommissionToReceive,
      bookings: enrichedBookings,
      extraCharges: cycleExtraCharges,
    };
  }

  // ===========================================================================
  // Admin CRUD Operations (Bloqueios, Cupons, Lavadores, Agendamentos)
  // Compatível 100% com Modo Demo e Google Sheets API v4
  // ===========================================================================

  private async rewriteSmallTab(
    tabName: string,
    endCol: string,
    rows: (string | number)[][]
  ): Promise<void> {
    const client = this.getGoogleSheetsClient();
    const safeRows = rows.map((row) =>
      row.map((cell) => (typeof cell === 'string' ? escapeSheetFormula(cell) : cell))
    );

    // Escreve primeiro as novas linhas (evita zerar a aba em caso de falha transitória)
    if (safeRows.length > 0) {
      await client.spreadsheets.values.update({
        spreadsheetId: env.google.sheetId,
        range: `${tabName}!A2:${endCol}${safeRows.length + 1}`,
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: safeRows },
      });
    }

    // Limpa somente eventuais linhas excedentes antigas abaixo do novo conjunto
    const clearStartRow = safeRows.length + 2;
    await client.spreadsheets.values.clear({
      spreadsheetId: env.google.sheetId,
      range: `${tabName}!A${clearStartRow}:${endCol}`,
    });
  }

  // --- Bloqueios (Dia todo, Manhã, Tarde ou Horário específico) ---

  public async upsertBloqueio(input: {
    data: string;
    periodo: string;
    motivo?: string;
  }): Promise<BloqueioRecord> {
    const dataIso = normalizeDateToISO(input.data);
    const periodo = normalizeBloqueioPeriodo(input.periodo);
    if (!periodo) {
      throw new Error(
        `Período/horário inválido: "${input.periodo}". Use DIA_TODO, MANHA, TARDE ou um horário (${STANDARD_SLOTS.join(', ')}).`
      );
    }
    const motivo = String(input.motivo || 'Bloqueio operacional').trim() || 'Bloqueio operacional';
    const record: BloqueioRecord = { Data: dataIso, Periodo: periodo, Motivo: motivo };

    return this.withLock('tab:Bloqueios', async () => {
      const list = await this.listBloqueios();
      const idx = list.findIndex((b) => b.Data === dataIso && b.Periodo === periodo);
      if (idx >= 0) {
        list[idx] = record;
      } else {
        list.push(record);
      }

      list.sort((a, b) =>
        a.Data === b.Data ? a.Periodo.localeCompare(b.Periodo) : a.Data.localeCompare(b.Data)
      );

      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        db.bloqueios = list;
        this.saveDemoDb(db);
      } else {
        await this.rewriteSmallTab(
          SHEET_TABS.BLOQUEIOS,
          'C',
          list.map((b) => [b.Data, b.Periodo, b.Motivo])
        );
      }

      return record;
    });
  }

  public async deleteBloqueio(data: string, periodoInput: string): Promise<{ deleted: boolean }> {
    const dataIso = normalizeDateToISO(data);
    const periodo = normalizeBloqueioPeriodo(periodoInput);
    if (!periodo) {
      throw new Error(`Período/horário inválido: "${periodoInput}".`);
    }

    return this.withLock('tab:Bloqueios', async () => {
      const list = await this.listBloqueios();
      const next = list.filter((b) => !(b.Data === dataIso && b.Periodo === periodo));
      const deleted = next.length < list.length;

      if (!deleted) {
        return { deleted: false };
      }

      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        db.bloqueios = next;
        this.saveDemoDb(db);
      } else {
        await this.rewriteSmallTab(
          SHEET_TABS.BLOQUEIOS,
          'C',
          next.map((b) => [b.Data, b.Periodo, b.Motivo])
        );
      }

      return { deleted: true };
    });
  }

  // --- Cupons ---

  public async upsertCupom(input: {
    codigo: string;
    tipo: 'PORCENTAGEM' | 'FIXO';
    valor: number;
    status?: 'ativo' | 'inativo';
  }): Promise<CupomRecord> {
    const codigo = String(input.codigo || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_-]/g, '');

    if (codigo.length < 3) {
      throw new Error('O código do cupom deve ter pelo menos 3 caracteres alfanuméricos.');
    }

    const tipo = input.tipo === 'FIXO' ? 'FIXO' : 'PORCENTAGEM';
    const valor = Math.round(Number(input.valor) * 100) / 100;
    if (!Number.isFinite(valor) || valor <= 0) {
      throw new Error('O valor do desconto deve ser maior que zero.');
    }
    if (tipo === 'PORCENTAGEM' && valor > 100) {
      throw new Error('Cupons percentuais devem ter valor entre 1% e 100%.');
    }

    const status: 'ativo' | 'inativo' = input.status === 'inativo' ? 'inativo' : 'ativo';
    const record: CupomRecord = { Codigo: codigo, Tipo: tipo, Valor: valor, Status: status };

    return this.withLock('tab:Cupons', async () => {
      const list = await this.listCupons();
      const idx = list.findIndex((c) => c.Codigo.toUpperCase() === codigo);
      if (idx >= 0) {
        list[idx] = record;
      } else {
        list.push(record);
      }

      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        db.cupons = list;
        this.saveDemoDb(db);
      } else {
        await this.rewriteSmallTab(
          SHEET_TABS.CUPONS,
          'D',
          list.map((c) => [c.Codigo, c.Tipo, c.Valor, c.Status])
        );
      }

      return record;
    });
  }

  public async toggleCupomStatus(codigoInput: string): Promise<CupomRecord> {
    const codigo = String(codigoInput || '').trim().toUpperCase();
    return this.withLock('tab:Cupons', async () => {
      const list = await this.listCupons();
      const idx = list.findIndex((c) => c.Codigo.toUpperCase() === codigo);
      if (idx === -1) {
        throw new Error(`Cupom "${codigo}" não encontrado.`);
      }

      const updated: CupomRecord = {
        ...list[idx],
        Status: list[idx].Status === 'ativo' ? 'inativo' : 'ativo',
      };
      list[idx] = updated;

      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        db.cupons = list;
        this.saveDemoDb(db);
      } else {
        await this.rewriteSmallTab(
          SHEET_TABS.CUPONS,
          'D',
          list.map((c) => [c.Codigo, c.Tipo, c.Valor, c.Status])
        );
      }

      return updated;
    });
  }

  public async deleteCupom(codigoInput: string): Promise<{ deleted: boolean }> {
    const codigo = String(codigoInput || '').trim().toUpperCase();
    return this.withLock('tab:Cupons', async () => {
      const list = await this.listCupons();
      const next = list.filter((c) => c.Codigo.toUpperCase() !== codigo);
      const deleted = next.length < list.length;

      if (!deleted) return { deleted: false };

      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        db.cupons = next;
        this.saveDemoDb(db);
      } else {
        await this.rewriteSmallTab(
          SHEET_TABS.CUPONS,
          'D',
          next.map((c) => [c.Codigo, c.Tipo, c.Valor, c.Status])
        );
      }

      return { deleted: true };
    });
  }

  // --- Lavadores / Unidades Móveis ---

  public async upsertLavador(input: UpsertLavadorInput): Promise<LavadorRecord> {
    const nome = String(input.Nome || '').trim();
    const sobrenome = String(input.Sobrenome || '').trim();
    if (nome.length < 2) {
      throw new Error('Informe o nome do lavador.');
    }
    const motoModelo = String(input.Moto_Modelo || '').trim();
    if (motoModelo.length < 2) {
      throw new Error('Informe o modelo da moto/unidade.');
    }

    return this.withLock('tab:Lavadores', async () => {
      const list = await this.listLavadores();
      let idMoto = String(input.ID_Moto || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9_-]/g, '');

      if (!idMoto) {
        let seq = list.length + 1;
        while (list.some((w) => w.ID_Moto === `MOTO-${String(seq).padStart(2, '0')}`)) {
          seq += 1;
        }
        idMoto = `MOTO-${String(seq).padStart(2, '0')}`;
      }

      const record: LavadorRecord = {
        ID_Moto: idMoto,
        Nome: nome,
        Sobrenome: sobrenome,
        Telefone: normalizePhoneBR(String(input.Telefone || '')),
        Moto_Modelo: motoModelo,
        Cor: String(input.Cor || '').trim(),
        Placa: String(input.Placa || '').trim().toUpperCase(),
        Foto_URL: String(input.Foto_URL || '').trim(),
        Status: input.Status === 'inativo' ? 'inativo' : 'ativo',
        Email: String(input.Email || '').trim(),
      };

      const idx = list.findIndex((w) => w.ID_Moto.toUpperCase() === idMoto);
      if (idx >= 0) {
        list[idx] = record;
      } else {
        list.push(record);
      }

      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        db.lavadores = list;
        this.saveDemoDb(db);
      } else {
        await this.rewriteSmallTab(
          SHEET_TABS.LAVADORES,
          'J',
          list.map((w) => [
            w.ID_Moto,
            w.Nome,
            w.Sobrenome,
            w.Telefone,
            w.Moto_Modelo,
            w.Cor,
            w.Placa,
            w.Foto_URL,
            w.Status,
            w.Email,
          ])
        );
      }

      return record;
    });
  }

  public async toggleLavadorStatus(idMotoInput: string): Promise<LavadorRecord> {
    const idMoto = String(idMotoInput || '').trim().toUpperCase();
    return this.withLock('tab:Lavadores', async () => {
      const list = await this.listLavadores();
      const idx = list.findIndex((w) => w.ID_Moto.toUpperCase() === idMoto);
      if (idx === -1) {
        throw new Error(`Lavador "${idMoto}" não encontrado.`);
      }

      const currentStatus = list[idx].Status === 'ativo' ? 'ativo' : 'inativo';
      const activeCount = list.filter((w) => w.Status === 'ativo').length;
      if (currentStatus === 'ativo' && activeCount <= 1) {
        throw new Error(
          'Não é possível desativar o único lavador ativo. Cadastre ou ative outro antes.'
        );
      }

      const updated: LavadorRecord = {
        ...list[idx],
        Status: currentStatus === 'ativo' ? 'inativo' : 'ativo',
      };
      list[idx] = updated;

      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        db.lavadores = list;
        this.saveDemoDb(db);
      } else {
        await this.rewriteSmallTab(
          SHEET_TABS.LAVADORES,
          'J',
          list.map((w) => [
            w.ID_Moto,
            w.Nome,
            w.Sobrenome,
            w.Telefone,
            w.Moto_Modelo,
            w.Cor,
            w.Placa,
            w.Foto_URL,
            w.Status,
            w.Email,
          ])
        );
      }

      return updated;
    });
  }

  public async deleteLavador(idMotoInput: string): Promise<{ deleted: boolean }> {
    const idMoto = String(idMotoInput || '').trim().toUpperCase();
    return this.withLock('tab:Lavadores', async () => {
      const list = await this.listLavadores();
      if (list.length <= 1) {
        throw new Error('É necessário manter pelo menos 1 lavador cadastrado no sistema.');
      }

      const next = list.filter((w) => w.ID_Moto.toUpperCase() !== idMoto);
      const deleted = next.length < list.length;
      if (!deleted) return { deleted: false };

      if (!next.some((w) => w.Status === 'ativo')) {
        next[0] = { ...next[0], Status: 'ativo' };
      }

      if (this.useDemoStorage) {
        const db = this.loadDemoDb();
        db.lavadores = next;
        this.saveDemoDb(db);
      } else {
        await this.rewriteSmallTab(
          SHEET_TABS.LAVADORES,
          'J',
          next.map((w) => [
            w.ID_Moto,
            w.Nome,
            w.Sobrenome,
            w.Telefone,
            w.Moto_Modelo,
            w.Cor,
            w.Placa,
            w.Foto_URL,
            w.Status,
            w.Email,
          ])
        );
      }

      return { deleted: true };
    });
  }

  // --- Gestão de Agendamentos (Reagendar / Cancelar / Expirar Pix pendentes) ---

  public async rescheduleOrUpdateAgendamento(
    idOs: string,
    updates: {
      data?: string;
      horario?: string;
      unidadeMoto?: string;
      endereco?: string;
      veiculo?: string;
      placa?: string;
      statusOs?: string;
      statusPagamento?: string;
    }
  ): Promise<AgendamentoRecord> {
    const cleanId = String(idOs || '').trim().toUpperCase();
    const existingList = await this.listAgendamentos();
    const existing = existingList.find((a) => a.ID_OS.toUpperCase() === cleanId);
    if (!existing) {
      throw new Error(`OS ${idOs} não encontrada.`);
    }

    const patch: Partial<Omit<AgendamentoRecord, 'ID_OS' | 'rowNumber'>> = {};

    const nextDate = updates.data ? normalizeDateToISO(updates.data) : existing.Data_Servico;
    const nextSlot = updates.horario ? normalizeSlot(updates.horario) : normalizeSlot(existing.Horario);
    if (updates.horario && !nextSlot) {
      throw new Error(`Horário inválido: "${updates.horario}".`);
    }
    const finalSlot = nextSlot || existing.Horario;
    const nextMoto = updates.unidadeMoto
      ? updates.unidadeMoto.trim().toUpperCase()
      : existing.Unidade_Moto;
    const nextStatusOs = updates.statusOs ? updates.statusOs.trim().toLowerCase() : existing.Status_OS;

    const wasInactive =
      INACTIVE_BOOKING_STATUSES.has(existing.Status_OS.toLowerCase()) ||
      INACTIVE_BOOKING_STATUSES.has(existing.Status_Pagamento.toLowerCase());

    let nextStatusPay = updates.statusPagamento
      ? updates.statusPagamento.trim().toLowerCase()
      : existing.Status_Pagamento;

    // Se o admin reativar uma OS cancelada/expirada sem informar statusPagamento, restaura status de pagamento coerente (evita OS zumbi!)
    const reactivatingToActiveOs =
      wasInactive &&
      !INACTIVE_BOOKING_STATUSES.has(nextStatusOs) &&
      !updates.statusPagamento &&
      INACTIVE_BOOKING_STATUSES.has(existing.Status_Pagamento.toLowerCase());

    if (reactivatingToActiveOs) {
      const meta = await this.getOsPaymentMeta(existing.ID_OS);
      const inferredMode = meta?.paymentMode || (nextStatusOs === 'aguardando_pagamento' ? 'antecipado' : 'antes_servico');
      nextStatusPay =
        nextStatusOs === 'aguardando_pagamento'
          ? 'aguardando_pagamento'
          : inferredMode === 'apos_lavagem'
            ? 'pos_pago_pendente'
            : 'pendente_no_local';
    }

    const willBeActive =
      !INACTIVE_BOOKING_STATUSES.has(nextStatusOs) &&
      !INACTIVE_BOOKING_STATUSES.has(nextStatusPay.toLowerCase());
    const dateOrSlotChanged = nextDate !== existing.Data_Servico || finalSlot !== existing.Horario;
    const slotOrMotoChanged =
      dateOrSlotChanged || nextMoto.toUpperCase() !== existing.Unidade_Moto.toUpperCase();
    const needsSlotConflictGuard = willBeActive && (slotOrMotoChanged || wasInactive);

    const executeReschedule = async (): Promise<AgendamentoRecord> => {
      const freshList = await this.listAgendamentos();
      if (needsSlotConflictGuard) {
        const conflict = freshList.find(
          (a) =>
            a.ID_OS.toUpperCase() !== existing.ID_OS.toUpperCase() &&
            a.Data_Servico === nextDate &&
            a.Horario === finalSlot &&
            a.Unidade_Moto.toUpperCase() === nextMoto.toUpperCase() &&
            !INACTIVE_BOOKING_STATUSES.has(a.Status_OS.toLowerCase()) &&
            !INACTIVE_BOOKING_STATUSES.has(a.Status_Pagamento.toLowerCase())
        );
        if (conflict) {
          throw new Error(
            `A unidade ${nextMoto} já está ocupada em ${nextDate} às ${finalSlot} (OS ${conflict.ID_OS}).`
          );
        }
      }

      if (updates.data) patch.Data_Servico = nextDate;
      if (updates.horario) patch.Horario = finalSlot;
      if (updates.unidadeMoto) patch.Unidade_Moto = nextMoto;
      if (updates.endereco !== undefined) patch.Endereco = updates.endereco.trim();
      if (updates.veiculo !== undefined) patch.Veiculo = updates.veiculo.trim();
      if (updates.placa !== undefined) patch.Placa = updates.placa.trim().toUpperCase();
      if (updates.statusOs !== undefined) patch.Status_OS = nextStatusOs;
      if (updates.statusPagamento !== undefined || reactivatingToActiveOs) {
        patch.Status_Pagamento = nextStatusPay;
      }

      const updated = await this.updateAgendamento(existing.ID_OS, patch);

      // Limpa lembrete pré-lavagem se reagendou data/horário; registra completedAt se concluiu pelo admin
      if (dateOrSlotChanged) {
        await this.setOsPaymentMeta(existing.ID_OS, { preWashReminderSentAt: undefined });
      }
      if (nextStatusOs === 'concluido' && existing.Status_OS.toLowerCase() !== 'concluido') {
        await this.setOsPaymentMeta(existing.ID_OS, { completedAt: getBelemNow().isoDateTime });
      }

      return updated;
    };

    if (needsSlotConflictGuard) {
      return this.withLock(`slot:${nextDate}:${finalSlot}`, executeReschedule);
    }
    return executeReschedule();
  }

  public async cancelAgendamento(idOs: string): Promise<AgendamentoRecord> {
    const cleanId = String(idOs || '').trim().toUpperCase();
    const all = await this.listAgendamentos();
    const existing = all.find((a) => a.ID_OS.toUpperCase() === cleanId);
    if (!existing) {
      throw new Error(`OS ${idOs} não encontrada.`);
    }

    const payLower = existing.Status_Pagamento.toLowerCase();
    const nextPaymentStatus =
      payLower === 'aguardando_pagamento' ||
      payLower === 'pendente_no_local' ||
      payLower === 'pos_pago_pendente'
        ? 'cancelado'
        : existing.Status_Pagamento;

    return this.updateAgendamento(existing.ID_OS, {
      Status_OS: 'cancelado',
      Status_Pagamento: nextPaymentStatus,
    });
  }

  public parseBelemDateTimeMs(dateTimeStr: string): number | null {
    const match = String(dateTimeStr || '')
      .trim()
      .match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
    if (!match) return null;
    const ms = Date.parse(`${match[1]}T${match[2]}-03:00`);
    return Number.isFinite(ms) ? ms : null;
  }

  public async expireStalePendingBookings(
    maxAgeMinutes = 30,
    referenceDate: Date = new Date()
  ): Promise<{ expiredCount: number; expiredOsCodes: string[] }> {
    const thresholdMs = referenceDate.getTime() - Math.max(1, maxAgeMinutes) * 60 * 1000;
    const all = await this.listAgendamentos();
    const expiredOsCodes: string[] = [];

    for (const item of all) {
      if (
        item.Status_Pagamento.toLowerCase() !== 'aguardando_pagamento' ||
        item.Status_OS.toLowerCase() !== 'aguardando_pagamento'
      ) {
        continue;
      }

      const createdMs = this.parseBelemDateTimeMs(item.Data_Criacao);
      if (createdMs !== null && createdMs <= thresholdMs) {
        await this.updateAgendamento(item.ID_OS, {
          Status_OS: 'cancelado',
          Status_Pagamento: 'expirado',
        });
        expiredOsCodes.push(item.ID_OS);
      }
    }

    return { expiredCount: expiredOsCodes.length, expiredOsCodes };
  }

  // --- Executive Dashboard Analytics + CRM ---

  public async getDashboardAnalytics(
    monthKeyInput?: string,
    referenceDate: Date = new Date()
  ): Promise<DashboardAnalytics> {
    const nowBelem = getBelemNow(referenceDate);
    const todayIso = nowBelem.isoDate;
    const cycleRange = getBillingCycleRange(monthKeyInput, referenceDate);
    const monthKey = cycleRange.cycleKey;

    const [agendamentos, bloqueios, cupons, lavadores, extraCharges, allExtraCharges] = await Promise.all([
      this.listAgendamentos(),
      this.listBloqueios(),
      this.listCupons(),
      this.listLavadores(),
      this.listWasherExtraCharges({ cycleKey: monthKey }),
      this.listWasherExtraCharges(),
    ]);

    const monthBookings = agendamentos.filter(
      (a) => a.Data_Servico && getBillingCycleKeyForDate(a.Data_Servico) === monthKey
    );

    const paidFieldExtrasMonth = extraCharges.filter((e) => e.statusPagamento === 'pago');
    const allPaidFieldExtras = allExtraCharges.filter((e) => e.statusPagamento === 'pago');
    const paidExtrasByOs = new Map<string, number>();
    for (const e of allPaidFieldExtras) {
      const k = e.osCode.toUpperCase();
      paidExtrasByOs.set(k, Math.round(((paidExtrasByOs.get(k) || 0) + (e.valorTotal || 0)) * 100) / 100);
    }

    const isConfirmed = (a: AgendamentoRecord) => this.isConfirmedForMonthlyGoal(a);
    const isPending = (a: AgendamentoRecord) =>
      (a.Status_Pagamento.toLowerCase() === 'aguardando_pagamento' ||
        a.Status_Pagamento.toLowerCase() === 'pendente_no_local' ||
        a.Status_Pagamento.toLowerCase() === 'pos_pago_pendente') &&
      !INACTIVE_BOOKING_STATUSES.has(a.Status_OS.toLowerCase());
    const isCancelled = (a: AgendamentoRecord) =>
      INACTIVE_BOOKING_STATUSES.has(a.Status_OS.toLowerCase()) ||
      INACTIVE_BOOKING_STATUSES.has(a.Status_Pagamento.toLowerCase());

    const confirmedMonth = monthBookings.filter(isConfirmed);
    const pendingMonth = monthBookings.filter(isPending);
    const cancelledMonth = monthBookings.filter(isCancelled);

    const confirmedOsSet = new Set(agendamentos.filter(isConfirmed).map((a) => a.ID_OS.toUpperCase()));
    // Extras de campo já pagos em OS ainda pendentes/inativas (evita omitir receita recebida sem duplicar OS já pagas)
    const unpaidOsPaidExtrasMonth = paidFieldExtrasMonth.filter(
      (e) => !confirmedOsSet.has(e.osCode.toUpperCase())
    );
    const unpaidOsPaidExtrasRevenueMonth = unpaidOsPaidExtrasMonth.reduce(
      (sum, e) => sum + (e.valorTotal || 0),
      0
    );

    const faturamentoConfirmadoMes =
      Math.round(
        (confirmedMonth.reduce((sum, a) => sum + (a.Valor_Total || 0), 0) +
          unpaidOsPaidExtrasRevenueMonth) *
          100
      ) / 100;
    const receitaPendentePix =
      Math.round(
        pendingMonth.reduce((sum, a) => {
          const alreadyPaidExtras = paidExtrasByOs.get(a.ID_OS.toUpperCase()) || 0;
          const remaining = Math.max(0, (a.Valor_Total || 0) - alreadyPaidExtras);
          return sum + remaining;
        }, 0) * 100
      ) / 100;
    const totalComissoesLavagensMes = Math.round(
      confirmedMonth.reduce((sum, a) => sum + (a.Comissao_Lavador || 0), 0) * 100
    ) / 100;
    const totalFieldExtrasCommissionMes = Math.round(
      paidFieldExtrasMonth.reduce((sum, e) => sum + (e.comissaoLavador || 0), 0) * 100
    ) / 100;
    const totalComissoesMes =
      Math.round((totalComissoesLavagensMes + totalFieldExtrasCommissionMes) * 100) / 100;
    const ticketMedio =
      confirmedMonth.length > 0
        ? Math.round((faturamentoConfirmadoMes / confirmedMonth.length) * 100) / 100
        : 0;

    const todayBookings = agendamentos.filter(
      (a) => a.Data_Servico === todayIso && !isCancelled(a)
    );
    const unpaidOsPaidExtrasToday = allPaidFieldExtras
      .filter((e) => e.dataServico === todayIso && !confirmedOsSet.has(e.osCode.toUpperCase()))
      .reduce((sum, e) => sum + (e.valorTotal || 0), 0);
    const faturamentoHoje =
      Math.round(
        (todayBookings.filter(isConfirmed).reduce((sum, a) => sum + (a.Valor_Total || 0), 0) +
          unpaidOsPaidExtrasToday) *
          100
      ) / 100;

    const concluidosMes = monthBookings.filter(
      (a) => a.Status_OS.toLowerCase() === 'concluido'
    ).length;
    const emDeslocamentoMes = monthBookings.filter(
      (a) => a.Status_OS.toLowerCase() === 'em_deslocamento'
    ).length;

    const nonCancelledCount = monthBookings.length;
    const taxaConversao =
      nonCancelledCount > 0
        ? Math.round((confirmedMonth.length / nonCancelledCount) * 1000) / 10
        : 0;

    const staleThresholdMs = referenceDate.getTime() - 30 * 60 * 1000;
    const pendentesExpiradosCount = agendamentos.filter((a) => {
      if (
        a.Status_Pagamento.toLowerCase() !== 'aguardando_pagamento' ||
        a.Status_OS.toLowerCase() !== 'aguardando_pagamento'
      ) {
        return false;
      }
      const ms = this.parseBelemDateTimeMs(a.Data_Criacao);
      return ms !== null && ms <= staleThresholdMs;
    }).length;

    // Washer progress toward Meta 50 + immediate field extra commissions
    const washerProgress: DashboardWasherProgress[] = lavadores.map((w) => {
      const motoUpper = w.ID_Moto.toUpperCase();
      const washerConfirmed = confirmedMonth.filter((a) => a.Unidade_Moto.toUpperCase() === motoUpper);
      const confirmedCount = washerConfirmed.length;
      const completedCount = washerConfirmed.filter(
        (a) => a.Status_OS.toLowerCase() === 'concluido'
      ).length;
      const washBaseCommission =
        Math.round(
          washerConfirmed.reduce((sum, a) => sum + (a.Comissao_Lavador || 0), 0) * 100
        ) / 100;
      const washerPaidExtras = paidFieldExtrasMonth.filter(
        (e) => e.unidadeMoto.toUpperCase() === motoUpper
      );
      const fieldExtrasCommission =
        Math.round(
          washerPaidExtras.reduce((sum, e) => sum + (e.comissaoLavador || 0), 0) * 100
        ) / 100;
      const fieldExtrasRevenue =
        Math.round(
          washerPaidExtras.reduce((sum, e) => sum + (e.valorTotal || 0), 0) * 100
        ) / 100;
      const totalCommission =
        Math.round((washBaseCommission + fieldExtrasCommission) * 100) / 100;
      const washerUnpaidOsExtrasRev = washerPaidExtras
        .filter((e) => !confirmedOsSet.has(e.osCode.toUpperCase()))
        .reduce((sum, e) => sum + (e.valorTotal || 0), 0);
      const totalRevenue =
        Math.round(
          (washerConfirmed.reduce((sum, a) => sum + (a.Valor_Total || 0), 0) +
            washerUnpaidOsExtrasRev) *
            100
        ) / 100;
      const isWithinFixedSalaryGoal = confirmedCount < MONTHLY_FIXED_SALARY_GOAL;
      const progressPercent = Math.min(
        100,
        Math.round((confirmedCount / MONTHLY_FIXED_SALARY_GOAL) * 100)
      );
      const extrasSuffix =
        fieldExtrasCommission > 0 ? ` + ${formatBRL(fieldExtrasCommission)} extras` : '';
      const statusLabel =
        confirmedCount < MONTHLY_FIXED_SALARY_GOAL
          ? `${confirmedCount}/${MONTHLY_FIXED_SALARY_GOAL} — Salário Fixo (faltam ${MONTHLY_FIXED_SALARY_GOAL - confirmedCount})${extrasSuffix}`
          : `${confirmedCount}/${MONTHLY_FIXED_SALARY_GOAL} — Comissão Liberada (${formatBRL(totalCommission)})`;

      return {
        ID_Moto: w.ID_Moto,
        NomeCompleto: `${w.Nome} ${w.Sobrenome}`.trim(),
        Moto_Modelo: w.Moto_Modelo,
        Cor: w.Cor,
        Placa: w.Placa,
        Status: w.Status,
        Email: w.Email,
        Telefone: w.Telefone,
        confirmedCount,
        completedCount,
        goalLimit: MONTHLY_FIXED_SALARY_GOAL,
        progressPercent,
        isWithinFixedSalaryGoal,
        washBaseCommission,
        fieldExtrasCommission,
        fieldExtrasRevenue,
        totalCommission,
        totalRevenue,
        statusLabel,
        portalMagicLink: buildWasherPortalMagicLink(w.ID_Moto),
      };
    });

    // Daily chart series: 14 days centered around today when viewing current cycle, or full cycle days
    const dailyMap = new Map<
      string,
      { confirmedCount: number; revenue: number; pendingCount: number }
    >();
    const isCurrentCycle = monthKey === getBillingCycleKeyForDate(todayIso);
    const seriesDates: string[] = [];

    if (isCurrentCycle) {
      const baseDate = new Date(`${todayIso}T12:00:00Z`);
      for (let offset = -9; offset <= 4; offset += 1) {
        const d = new Date(baseDate.getTime() + offset * 86400000);
        const iso = d.toISOString().slice(0, 10);
        seriesDates.push(iso);
        dailyMap.set(iso, { confirmedCount: 0, revenue: 0, pendingCount: 0 });
      }
    } else {
      let cursor = cycleRange.startDate;
      let guard = 0;
      while (cursor <= cycleRange.endDate && guard < 45) {
        seriesDates.push(cursor);
        dailyMap.set(cursor, { confirmedCount: 0, revenue: 0, pendingCount: 0 });
        cursor = addDaysToIsoDate(cursor, 1);
        guard += 1;
      }
    }

    for (const a of agendamentos) {
      const bucket = dailyMap.get(a.Data_Servico);
      if (!bucket) continue;
      if (isConfirmed(a)) {
        bucket.confirmedCount += 1;
        bucket.revenue = Math.round((bucket.revenue + (a.Valor_Total || 0)) * 100) / 100;
      } else if (isPending(a)) {
        bucket.pendingCount += 1;
      }
    }
    for (const e of allPaidFieldExtras) {
      if (confirmedOsSet.has(e.osCode.toUpperCase())) continue;
      const bucket = dailyMap.get(e.dataServico);
      if (!bucket) continue;
      bucket.revenue = Math.round((bucket.revenue + (e.valorTotal || 0)) * 100) / 100;
    }

    const dailySeries = seriesDates.map((date) => {
      const b = dailyMap.get(date)!;
      const [, mm, dd] = date.split('-');
      return {
        date,
        label: `${dd}/${mm}`,
        confirmedCount: b.confirmedCount,
        revenue: b.revenue,
        pendingCount: b.pendingCount,
      };
    });

    // Service breakdown
    const serviceMap = new Map<string, { count: number; revenue: number }>();
    for (const a of confirmedMonth) {
      const key = a.Servico || 'Outros';
      const curr = serviceMap.get(key) || { count: 0, revenue: 0 };
      curr.count += 1;
      curr.revenue = Math.round((curr.revenue + (a.Valor_Total || 0)) * 100) / 100;
      serviceMap.set(key, curr);
    }
    const serviceBreakdown = Array.from(serviceMap.entries())
      .map(([servico, stats]) => ({ servico, ...stats }))
      .sort((a, b) => b.count - a.count);

    // Extra attach breakdown
    const extraMap = new Map<string, number>();
    for (const a of confirmedMonth) {
      if (!a.Extras_Adicionais) continue;
      const items = a.Extras_Adicionais.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const extra of items) {
        extraMap.set(extra, (extraMap.get(extra) || 0) + 1);
      }
    }
    const extraBreakdown = Array.from(extraMap.entries())
      .map(([extra, count]) => ({
        extra,
        count,
        attachRatePercent:
          confirmedMonth.length > 0
            ? Math.round((count / confirmedMonth.length) * 1000) / 10
            : 0,
      }))
      .sort((a, b) => b.count - a.count);

    // Coupon usage stats (all-time across agendamentos)
    const couponStats = cupons.map((c) => {
      const matching = agendamentos.filter(
        (a) => a.Cupom_Aplicado && a.Cupom_Aplicado.toUpperCase() === c.Codigo.toUpperCase()
      );
      const confirmedUses = matching.filter(isConfirmed);
      return {
        codigo: c.Codigo,
        tipo: c.Tipo,
        valor: c.Valor,
        status: c.Status,
        usesConfirmed: confirmedUses.length,
        usesTotal: matching.length,
        revenueGenerated:
          Math.round(
            confirmedUses.reduce((sum, a) => sum + (a.Valor_Total || 0), 0) * 100
          ) / 100,
      };
    });

    // CRM Customer aggregation
    const customerMap = new Map<
      string,
      {
        clienteWhats: string;
        clienteNome: string;
        veiculos: Set<string>;
        placas: Set<string>;
        ultimoEndereco: string;
        totalAgendamentos: number;
        lavagensConfirmadas: number;
        totalGasto: number;
        ultimaLavagem: string;
      }
    >();

    for (const a of agendamentos) {
      const phoneKey = getPhoneMatchKeyBR(a.Cliente_Whats) || a.Cliente_Nome.toLowerCase();
      if (!phoneKey) continue;
      const existing = customerMap.get(phoneKey) || {
        clienteWhats: normalizePhoneBR(a.Cliente_Whats) || a.Cliente_Whats,
        clienteNome: a.Cliente_Nome,
        veiculos: new Set<string>(),
        placas: new Set<string>(),
        ultimoEndereco: a.Endereco,
        totalAgendamentos: 0,
        lavagensConfirmadas: 0,
        totalGasto: 0,
        ultimaLavagem: '',
      };

      existing.clienteNome = a.Cliente_Nome || existing.clienteNome;
      existing.ultimoEndereco = a.Endereco || existing.ultimoEndereco;
      if (a.Veiculo) existing.veiculos.add(a.Veiculo);
      if (a.Placa) existing.placas.add(a.Placa);
      existing.totalAgendamentos += 1;

      if (isConfirmed(a)) {
        existing.lavagensConfirmadas += 1;
        existing.totalGasto = Math.round((existing.totalGasto + (a.Valor_Total || 0)) * 100) / 100;
        if (!existing.ultimaLavagem || a.Data_Servico > existing.ultimaLavagem) {
          existing.ultimaLavagem = a.Data_Servico;
        }
      } else {
        const paidOnUnpaid = paidExtrasByOs.get(a.ID_OS.toUpperCase()) || 0;
        if (paidOnUnpaid > 0) {
          existing.totalGasto = Math.round((existing.totalGasto + paidOnUnpaid) * 100) / 100;
        }
      }

      customerMap.set(phoneKey, existing);
    }

    const todayNoonMs = Date.parse(`${todayIso}T12:00:00Z`);
    const customers: DashboardCustomerCRM[] = Array.from(customerMap.values())
      .map((c) => {
        let diasSemLavar: number | null = null;
        if (c.ultimaLavagem && /^\d{4}-\d{2}-\d{2}$/.test(c.ultimaLavagem)) {
          const lastMs = Date.parse(`${c.ultimaLavagem}T12:00:00Z`);
          if (Number.isFinite(lastMs)) {
            diasSemLavar = Math.floor((todayNoonMs - lastMs) / 86400000);
          }
        }
        return {
          clienteWhats: c.clienteWhats,
          clienteNome: c.clienteNome,
          veiculos: Array.from(c.veiculos),
          placas: Array.from(c.placas),
          ultimoEndereco: c.ultimoEndereco,
          totalAgendamentos: c.totalAgendamentos,
          lavagensConfirmadas: c.lavagensConfirmadas,
          totalGasto: c.totalGasto,
          ultimaLavagem: c.ultimaLavagem,
          diasSemLavar,
          precisaReativacao: diasSemLavar !== null && diasSemLavar >= 15,
          magicLink: c.clienteWhats ? buildCustomerMagicLink(c.clienteWhats) : '',
        };
      })
      .sort((a, b) => b.totalGasto - a.totalGasto || b.totalAgendamentos - a.totalAgendamentos);

    return {
      monthKey,
      cycleRange,
      todayIso,
      kpis: {
        faturamentoConfirmadoMes,
        faturamentoHoje,
        receitaPendentePix,
        ticketMedio,
        totalAgendamentosMes: monthBookings.length,
        confirmadosMes: confirmedMonth.length,
        concluidosMes,
        emDeslocamentoMes,
        pendentesMes: pendingMonth.length,
        canceladosMes: cancelledMonth.length,
        taxaConversao,
        totalComissoesLavagensMes,
        totalFieldExtrasCommissionMes,
        totalComissoesMes,
        agendamentosHoje: todayBookings.length,
        pendentesExpiradosCount,
        lavadoresAtivos: lavadores.filter((w) => w.Status === 'ativo').length,
        cuponsAtivos: cupons.filter((c) => c.Status === 'ativo').length,
        bloqueiosFuturos: bloqueios.filter((b) => b.Data >= todayIso).length,
      },
      washerProgress,
      dailySeries,
      serviceBreakdown,
      extraBreakdown,
      couponStats,
      customers,
    };
  }
}

export const sheetsService = new SheetsService();
