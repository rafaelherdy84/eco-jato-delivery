export type VehicleCategory = 'hatch_sedan' | 'suv_picape';

export interface BaseService {
  id: string;
  officialName: string;
  category: VehicleCategory;
  includesWax: boolean;
  price: number;
  commission: number;
  durationMinutes: number;
  highlightBadge?: string;
  shortDescription: string;
}

export interface ExtraService {
  id: string;
  officialName: string;
  price: number;
  commission: number;
  shortDescription: string;
  upsellHint: string;
}

export const MONTHLY_FIXED_SALARY_GOAL = 50;

export const STANDARD_SLOTS = [
  '08:00',
  '09:30',
  '11:00',
  '13:30',
  '15:00',
  '16:30',
  '18:00',
] as const;

export type TimeSlot = (typeof STANDARD_SLOTS)[number];

export const MORNING_SLOTS: readonly TimeSlot[] = ['08:00', '09:30', '11:00'];
export const AFTERNOON_SLOTS: readonly TimeSlot[] = ['13:30', '15:00', '16:30', '18:00'];

export const SAME_DAY_MIN_LEAD_MINUTES = 120; // 2 horas de antecedência

export const CONFIRMED_GOAL_STATUSES = new Set([
  'pago',
  'confirmado',
  'em_deslocamento',
  'concluido',
]);

export const INACTIVE_BOOKING_STATUSES = new Set([
  'cancelado',
  'expirado',
  'reembolsado',
  'estornado',
]);

export const BASE_SERVICES: readonly BaseService[] = [
  {
    id: 'padrao_hatch_sedan',
    officialName: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
    category: 'hatch_sedan',
    includesWax: false,
    price: 70.0,
    commission: 24.0,
    durationMinutes: 75,
    shortDescription:
      'Lavagem técnica externa com produtos Vonixx/Cadillac, limpeza de rodas/caixas de roda, pretinho nos pneus e aspiração interna completa.',
  },
  {
    id: 'padrao_suv_picape',
    officialName: 'Lavagem Padrão + Aspiração – SUV / Picape',
    category: 'suv_picape',
    includesWax: false,
    price: 80.0,
    commission: 28.0,
    durationMinutes: 90,
    shortDescription:
      'Lavagem técnica para veículos maiores com produtos automotivos de alta linha, limpeza de rodas e aspiração interna detalhada.',
  },
  {
    id: 'cera_hatch_sedan',
    officialName: 'Lavagem Padrão + Aspiração + Cera – Hatch / Sedan',
    category: 'hatch_sedan',
    includesWax: true,
    price: 110.0,
    commission: 38.0,
    durationMinutes: 90,
    highlightBadge: 'Mais Escolhido • Proteção Sol & Chuva',
    shortDescription:
      'Todo o cuidado da Lavagem Padrão + Aspiração com aplicação de cera protetora de alto brilho contra o sol intenso e chuva forte de Belém.',
  },
  {
    id: 'cera_suv_picape',
    officialName: 'Lavagem Padrão + Aspiração + Cera – SUV / Picape',
    category: 'suv_picape',
    includesWax: true,
    price: 130.0,
    commission: 45.0,
    durationMinutes: 90,
    highlightBadge: 'Mais Escolhido • Proteção Sol & Chuva',
    shortDescription:
      'Lavagem completa para SUVs e Picapes + aspiração interna + proteção com cera automotiva premium que realça o brilho e repele água.',
  },
];

export const EXTRA_SERVICES: readonly ExtraService[] = [
  {
    id: 'hidratacao_couro',
    officialName: 'Limpeza e Hidratação de Couro',
    price: 50.0,
    commission: 15.0,
    shortDescription: 'Higienização suave e hidratação com condicionador para evitar ressecamento e rachaduras nos bancos.',
    upsellHint: 'Ideal para carros com bancos de couro expostos ao calor.',
  },
  {
    id: 'cristalizacao_vidros',
    officialName: 'Cristalização de Vidros',
    price: 40.0,
    commission: 12.0,
    shortDescription: 'Camada hidrorepelente no para-brisa que melhora drasticamente a visibilidade sob chuva forte.',
    upsellHint: 'Essencial para dirigir nas chuvas de Belém e viagens para Mosqueiro/Salinas.',
  },
  {
    id: 'revitalizacao_plasticos',
    officialName: 'Revitalização / Proteção de Plásticos',
    price: 30.0,
    commission: 10.0,
    shortDescription: 'Restaura o aspecto original dos plásticos externos e internos com proteção contra raios UV.',
    upsellHint: 'Devolve cor viva a para-choques, frisos e acabamentos ressecados.',
  },
  {
    id: 'remocao_piche',
    officialName: 'Remoção de Piche da Pintura',
    price: 30.0,
    commission: 10.0,
    shortDescription: 'Descontaminação segura de respingos de piche e asfalto sem agredir o verniz.',
    upsellHint: 'Perfeito após trechos em obras ou estradas recém-asfaltadas.',
  },
];

/**
 * Extras adicionais disponíveis para upsell em campo no Painel do Lavador
 * (inclui todos os EXTRA_SERVICES + upgrade de aplicação de cera no local).
 */
export const FIELD_UPSELL_ONLY_EXTRAS: readonly ExtraService[] = [
  {
    id: 'upgrade_cera_hatch_sedan',
    officialName: 'Aplicação de Cera Protetora – Hatch / Sedan',
    price: 40.0,
    commission: 14.0,
    shortDescription: 'Upgrade de enceramento protetor no local para veículos Hatch / Sedan.',
    upsellHint: 'Ideal quando o cliente agendou Lavagem Padrão sem cera.',
  },
  {
    id: 'upgrade_cera_suv_picape',
    officialName: 'Aplicação de Cera Protetora – SUV / Picape',
    price: 50.0,
    commission: 17.0,
    shortDescription: 'Upgrade de enceramento protetor no local para veículos SUV / Picape.',
    upsellHint: 'Ideal quando o cliente agendou Lavagem Padrão sem cera.',
  },
];

export const ALL_WASHER_FIELD_EXTRAS: readonly ExtraService[] = [
  ...EXTRA_SERVICES,
  ...FIELD_UPSELL_ONLY_EXTRAS,
];

function normalizeKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[–—-]/g, ' ')
    .replace(/[^a-z0-9+/ ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function resolveBaseService(input: string): BaseService | null {
  if (!input || !input.trim()) return null;
  const trimmed = input.trim();

  // Exact match by id or officialName
  const exact = BASE_SERVICES.find(
    (s) => s.id === trimmed || s.officialName === trimmed
  );
  if (exact) return exact;

  const key = normalizeKey(trimmed);
  const normalizedMatch = BASE_SERVICES.find(
    (s) => normalizeKey(s.officialName) === key || normalizeKey(s.id) === key
  );
  if (normalizedMatch) return normalizedMatch;

  // Smart fallback matching based on category + wax keywords
  const isSuv = /\b(suv|picape|pickup|caminhonete|hilux|sw4|compass|toro|creta|tracker|hrv|kicks|renegade|ranger|s10|corolla cross|t cross|t-cross|nivus|duster)\b/.test(key);
  const isHatchSedan = /\b(hatch|sedan|compacto|onix|hb20|polo|argo|mobi|kwid|corolla|civic|virtus|cronos|voyage|gol|ka|prisma|city|versa|yaris)\b/.test(key);
  const hasCera = /\b(cera|enceramento|protecao)\b/.test(key);

  if (isSuv || isHatchSedan) {
    const category: VehicleCategory = isSuv ? 'suv_picape' : 'hatch_sedan';
    return (
      BASE_SERVICES.find((s) => s.category === category && s.includesWax === hasCera) || null
    );
  }

  return null;
}

export function resolveExtraService(input: string, includeFieldUpgrades = false): ExtraService | null {
  if (!input || !input.trim()) return null;
  const trimmed = input.trim();
  const pool = includeFieldUpgrades ? ALL_WASHER_FIELD_EXTRAS : EXTRA_SERVICES;

  const exact = pool.find(
    (e) => e.id === trimmed || e.officialName === trimmed
  );
  if (exact) return exact;

  const key = normalizeKey(trimmed);
  const normalizedMatch = pool.find(
    (e) => normalizeKey(e.officialName) === key || normalizeKey(e.id) === key
  );
  if (normalizedMatch) return normalizedMatch;

  // Keyword fallback
  if (key.includes('couro')) return EXTRA_SERVICES[0];
  if (key.includes('cristaliza') || key.includes('vidro')) return EXTRA_SERVICES[1];
  if (key.includes('plastico') || key.includes('revitaliza')) return EXTRA_SERVICES[2];
  if (key.includes('piche')) return EXTRA_SERVICES[3];
  if (includeFieldUpgrades && key.includes('cera')) {
    return key.includes('suv') || key.includes('picape')
      ? FIELD_UPSELL_ONLY_EXTRAS[1]
      : FIELD_UPSELL_ONLY_EXTRAS[0];
  }

  return null;
}

export function formatBRL(value: number): string {
  return value.toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  });
}
