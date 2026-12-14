import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getBelemNow,
  isSlotAllowedByLeadTime,
  normalizeDateToISO,
  normalizePhoneBR,
  phonesMatchBR,
} from '../src/utils/dateNormalizer.js';
import {
  resolveBaseService,
  resolveExtraService,
} from '../src/config/catalog.js';
import {
  SheetsService,
  type AgendamentoRecord,
} from '../src/services/sheetsService.js';
import {
  buildWasherActionLinks,
  verifyActionToken,
} from '../src/utils/actionLinks.js';
import { CalendarService } from '../src/services/calendarService.js';
import {
  buildSalesSystemPrompt,
  formatForWhatsApp,
} from '../src/services/whatsappAgent.js';

function makeConfirmedWash(
  index: number,
  monthPrefix = '2026-12',
  statusOs = 'concluido',
  statusPagamento = 'pago'
): AgendamentoRecord {
  const day = String(((index - 1) % 28) + 1).padStart(2, '0');
  return {
    ID_OS: `EJ-SEED-${String(index).padStart(3, '0')}`,
    Data_Criacao: `${monthPrefix}-${day} 09:00:00`,
    Data_Servico: `${monthPrefix}-${day}`,
    Horario: '08:00',
    Cliente_Nome: `Cliente ${index}`,
    Cliente_Whats: '5591999991111',
    Endereco: 'Av. Nazaré, 100 - Belém',
    Veiculo: 'Onix Branco',
    Placa: 'QVA1A11',
    Servico: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
    Valor_Total: 70,
    Status_Pagamento: statusPagamento,
    Unidade_Moto: 'MOTO-01',
    Comissao_Lavador: 0,
    Status_OS: statusOs,
    MP_Payment_ID: `MP-${index}`,
    Cupom_Aplicado: '',
    Extras_Adicionais: '',
  };
}

test('Normalização estrita de datas (AAAA-MM-DD) respeitando fuso America/Belem (UTC-3)', () => {
  // 2026-12-14T01:30:00Z = 2026-12-13 22:30 em Belém!
  const lateNightUtc = new Date('2026-12-14T01:30:00.000Z');
  const belem = getBelemNow(lateNightUtc);
  assert.equal(belem.isoDate, '2026-12-13');
  assert.equal(belem.hour, 22);
  assert.equal(belem.minute, 30);

  assert.equal(normalizeDateToISO('hoje', lateNightUtc), '2026-12-13');
  assert.equal(normalizeDateToISO('amanhã', lateNightUtc), '2026-12-14');
  assert.equal(normalizeDateToISO('25/12/2026', lateNightUtc), '2026-12-25');
  assert.equal(normalizeDateToISO('2026/12/25', lateNightUtc), '2026-12-25');
  assert.equal(normalizeDateToISO('2026-12-25', lateNightUtc), '2026-12-25');

  assert.throws(() => normalizeDateToISO('31/02/2026', lateNightUtc));
  assert.equal(normalizePhoneBR('(91) 98888-7777'), '5591988887777');
});

test('Trava de 2 horas de antecedência no mesmo dia (America/Belem) e bloqueios administrativos', async () => {
  // 12:15 em Belém -> cutoff = 14:15 -> 13:30 bloqueado, 15:00 liberado
  const refDate = new Date('2026-12-13T15:15:00.000Z'); // 12:15 UTC-3

  assert.equal(isSlotAllowedByLeadTime('2026-12-13', '13:30', refDate), false);
  assert.equal(isSlotAllowedByLeadTime('2026-12-13', '15:00', refDate), true);

  const sheets = new SheetsService({
    demoMode: true,
    initialDemoData: {
      agendamentos: [
        {
          ...makeConfirmedWash(1, '2026-12'),
          Data_Servico: '2026-12-13',
          Horario: '16:30',
        },
        {
          ...makeConfirmedWash(2, '2026-12', 'cancelado', 'cancelado'),
          Data_Servico: '2026-12-13',
          Horario: '18:00',
        },
      ],
      bloqueios: [
        { Data: '2026-12-14', Periodo: 'DIA_TODO', Motivo: 'Manutenção moto' },
        { Data: '2026-12-15', Periodo: 'MANHA', Motivo: 'Reunião equipe' },
        { Data: '2026-12-16', Periodo: 'TARDE', Motivo: 'Chuva extrema' },
      ],
    },
  });

  // Hoje (12:15): 08:00..13:30 fora da trava 2h; 16:30 ocupado; 18:00 cancelado (livre!)
  const todayAvail = await sheets.consultarHorariosDisponiveis('13/12/2026', refDate);
  assert.deepEqual(todayAvail.availableSlots, ['15:00', '18:00']);

  // DIA_TODO
  const blockedDay = await sheets.consultarHorariosDisponiveis('2026-12-14', refDate);
  assert.deepEqual(blockedDay.availableSlots, []);
  assert.match(blockedDay.dayBlockedReason || '', /Manutenção moto/);

  // MANHA
  const blockedMorning = await sheets.consultarHorariosDisponiveis('2026-12-15', refDate);
  assert.deepEqual(blockedMorning.availableSlots, ['13:30', '15:00', '16:30', '18:00']);

  // TARDE
  const blockedAfternoon = await sheets.consultarHorariosDisponiveis('2026-12-16', refDate);
  assert.deepEqual(blockedAfternoon.availableSlots, ['08:00', '09:30', '11:00']);
});

test('Regra de Comissão Mensal: 1ª a 50ª = R$ 0,00 (Salário Fixo); 51ª libera comissão integral (Base + Extras)', async () => {
  const base49 = Array.from({ length: 49 }, (_, i) => makeConfirmedWash(i + 1, '2026-12'));
  // Adiciona 2 pedidos que NÃO devem contar (cancelado e aguardando_pagamento)
  base49.push(makeConfirmedWash(901, '2026-12', 'cancelado', 'cancelado'));
  base49.push(makeConfirmedWash(902, '2026-12', 'aguardando_pagamento', 'aguardando_pagamento'));

  const sheets = new SheetsService({
    demoMode: true,
    initialDemoData: { agendamentos: base49 },
  });

  const suvCera = resolveBaseService('Lavagem Padrão + Aspiração + Cera – SUV / Picape')!;
  const extraCouro = resolveExtraService('Limpeza e Hidratação de Couro')!;
  const extraVidros = resolveExtraService('Cristalização de Vidros')!;

  // 50ª lavagem no mês -> 0.00 (Salário Fixo)
  const calc50 = await sheets.calculateCommissionForWash({
    dataServicoIso: '2026-12-20',
    unidadeMoto: 'MOTO-01',
    baseService: suvCera,
    extraServices: [extraCouro, extraVidros],
  });
  assert.equal(calc50.washNumberInMonth, 50);
  assert.equal(calc50.isWithinFixedSalaryGoal, true);
  assert.equal(calc50.recordedCommission, 0.0);
  assert.equal(calc50.operationalLabel, 'Lavagem #50 de 50 - Salário Fixo');

  // Agora com 50 lavagens confirmadas -> 51ª libera comissão integral (45 + 15 + 12 = 72)
  const base50 = Array.from({ length: 50 }, (_, i) => makeConfirmedWash(i + 1, '2026-12'));
  const sheets50 = new SheetsService({
    demoMode: true,
    initialDemoData: { agendamentos: base50 },
  });

  const calc51 = await sheets50.calculateCommissionForWash({
    dataServicoIso: '2026-12-21',
    unidadeMoto: 'MOTO-01',
    baseService: suvCera,
    extraServices: [extraCouro, extraVidros],
  });
  assert.equal(calc51.washNumberInMonth, 51);
  assert.equal(calc51.isWithinFixedSalaryGoal, false);
  assert.equal(calc51.recordedCommission, 72.0);
  assert.match(calc51.operationalLabel, /72,00/);

  // Próximo mês (2027-01) zera o contador -> Lavagem #1 de 50 - Salário Fixo
  const calcNextMonth = await sheets50.calculateCommissionForWash({
    dataServicoIso: '2027-01-03',
    unidadeMoto: 'MOTO-01',
    baseService: suvCera,
    extraServices: [extraCouro],
  });
  assert.equal(calcNextMonth.washNumberInMonth, 1);
  assert.equal(calcNextMonth.recordedCommission, 0.0);
  assert.equal(calcNextMonth.operationalLabel, 'Lavagem #1 de 50 - Salário Fixo');
});

test('Validação de Cupons (PORCENTAGEM, FIXO e inativo) + Anti-duplicidade na criação e confirmação', async () => {
  const refDate = new Date('2026-12-13T12:00:00.000Z'); // 09:00 Belém
  const sheets = new SheetsService({
    demoMode: true,
    initialDemoData: { agendamentos: [] },
  });

  const perc = await sheets.validarCupom('eco10', 130);
  assert.equal(perc.valid, true);
  assert.equal(perc.valorDesconto, 13);
  assert.equal(perc.valorFinal, 117);

  const fixo = await sheets.validarCupom('BELEM15', 110);
  assert.equal(fixo.valid, true);
  assert.equal(fixo.valorDesconto, 15);
  assert.equal(fixo.valorFinal, 95);

  const inativo = await sheets.validarCupom('EXPIRADO20', 110);
  assert.equal(inativo.valid, false);

  // Criação com anti-duplicidade para mesmo cliente/data/horário/placa
  const input = {
    clienteNome: 'Rafael Mendes',
    clienteWhats: '(91) 98888-1234',
    endereco: 'Rua Domingos Marreiros, 400 - Umarizal, Belém',
    veiculo: 'Hyundai Creta Prata',
    placa: 'QVA-4B12',
    servico: 'Lavagem Padrão + Aspiração + Cera - SUV / Picape', // hífen comum -> normaliza para oficial com en-dash
    extras: ['Limpeza e Hidratação de Couro'],
    data: '15/12/2026',
    horario: '15:00',
    cupom: 'ECO10',
  };

  const first = await sheets.createAgendamento(input, refDate);
  assert.equal(first.reusedExisting, false);
  assert.equal(
    first.record.Servico,
    'Lavagem Padrão + Aspiração + Cera – SUV / Picape'
  );
  // 130 + 50 = 180 -> 10% OFF = 162
  assert.equal(first.record.Valor_Total, 162);
  assert.equal(first.record.Data_Servico, '2026-12-15');
  assert.equal(first.record.Comissao_Lavador, 0);

  const second = await sheets.createAgendamento(input, refDate);
  assert.equal(second.reusedExisting, true);
  assert.equal(second.record.ID_OS, first.record.ID_OS);

  // Confirmação idempotente (trava anti-duplicidade de webhook)
  const confirm1 = await sheets.confirmBookingPayment({ idOs: first.record.ID_OS });
  assert.equal(confirm1.alreadyConfirmed, false);
  assert.equal(confirm1.record.Status_Pagamento, 'pago');
  assert.equal(confirm1.record.Status_OS, 'confirmado');

  const confirm2 = await sheets.confirmBookingPayment({ idOs: first.record.ID_OS });
  assert.equal(confirm2.alreadyConfirmed, true);
});

test('Links blindados <...> do Google Agenda e assinatura HMAC das ações do lavador', async () => {
  const osCode = 'EJ-261213-ABCD';
  const links = buildWasherActionLinks(osCode);

  assert.ok(links.aCaminhoShielded.startsWith('<http'));
  assert.ok(links.aCaminhoShielded.endsWith('>'));
  assert.ok(links.concluirShielded.startsWith('<http'));
  assert.ok(links.concluirShielded.endsWith('>'));

  const urlObj = new URL(links.aCaminhoUrl);
  const token = urlObj.searchParams.get('token') || '';
  assert.equal(verifyActionToken(osCode, 'em_deslocamento', token), true);
  assert.equal(verifyActionToken(osCode, 'concluido', token), false);
  assert.equal(verifyActionToken(osCode, 'em_deslocamento', 'token-invalido'), false);

  const cal = new CalendarService();
  const sheets = new SheetsService({ demoMode: true, initialDemoData: { agendamentos: [] } });
  const washer = (await sheets.listLavadores())[0];
  const sampleRecord = makeConfirmedWash(1, '2026-12');
  sampleRecord.ID_OS = osCode;

  const event = await cal.createAppointmentEvent({
    record: sampleRecord,
    washer,
    commission: {
      monthKey: '2026-12',
      unidadeMoto: 'MOTO-01',
      confirmedCountBefore: 12,
      washNumberInMonth: 13,
      goalLimit: 50,
      isWithinFixedSalaryGoal: true,
      fullTableCommission: 24,
      recordedCommission: 0,
      operationalLabel: 'Lavagem #13 de 50 - Salário Fixo',
    },
  });

  assert.match(event.description, /Lavagem #13 de 50 - Salário Fixo/);
  assert.match(event.description, /<https?:\/\/.+\/api\/os\/EJ-261213-ABCD\/action\?status=em_deslocamento&token=/);
  assert.match(event.description, /<https?:\/\/.+\/api\/os\/EJ-261213-ABCD\/action\?status=concluido&token=/);
});

test('Agenda em tempo real no prompt do Agente IA (próximos dias livres + bloqueios + formatação WhatsApp)', async () => {
  const refDate = new Date('2026-12-14T12:00:00.000Z'); // 09:00 Belém
  const sheets = new SheetsService({
    demoMode: true,
    initialDemoData: {
      agendamentos: [],
      bloqueios: [
        { Data: '2026-12-14', Periodo: 'DIA_TODO', Motivo: 'Bloqueio operacional' },
        { Data: '2026-12-15', Periodo: 'DIA_TODO', Motivo: 'Bloqueio operacional' },
        { Data: '2026-12-16', Periodo: 'DIA_TODO', Motivo: 'Bloqueio operacional' },
      ],
    },
  });

  const upcoming = await sheets.consultarProximosDiasDisponiveis(5, refDate);
  assert.equal(upcoming.length, 5);
  assert.equal(upcoming[0].availableSlots.length, 0); // 14/12
  assert.equal(upcoming[1].availableSlots.length, 0); // 15/12
  assert.equal(upcoming[2].availableSlots.length, 0); // 16/12
  assert.ok(upcoming[3].availableSlots.includes('08:00')); // 17/12 livre!

  const prompt = buildSalesSystemPrompt({
    customerPhone: '5591984076853',
    profileName: 'Rafael',
    referenceDate: refDate,
    upcomingAvailability: upcoming,
  });

  assert.match(prompt, /15\/12\/2026.*SEM VAGAS \/ INDISPONÍVEL/);
  assert.match(prompt, /17\/12\/2026.*LIVRES → 08:00/);
  assert.equal(
    formatForWhatsApp('### Título\nUse **Lavagem com Cera** hoje!'),
    'Título\nUse *Lavagem com Cera* hoje!'
  );

  // Matching brasileiro tolerante ao 9º dígito + perfil recorrente no prompt
  assert.equal(phonesMatchBR('559184076853', '(91) 98407-6853'), true);
  assert.equal(phonesMatchBR('559184076853', '5591999990000'), false);

  const recurringPrompt = buildSalesSystemPrompt({
    customerPhone: '559184076853',
    referenceDate: refDate,
    upcomingAvailability: upcoming,
    customerProfile: {
      clienteWhats: '5591984076853',
      clienteNome: 'Rafael Herdy',
      endereco: 'Cidade Nova 4, WE 34, nº 51 - Ananindeua',
      veiculos: [{ veiculo: 'Hyundai Creta Prata', placa: 'QVA-4B12' }],
      ultimoServico: 'Lavagem Padrão + Aspiração + Cera – SUV / Picape',
      totalAgendamentos: 2,
      lavagensConfirmadas: 2,
    },
  });
  assert.match(recurringPrompt, /CLIENTE RECORRENTE IDENTIFICADO/);
  assert.match(recurringPrompt, /Hyundai Creta Prata/);
  assert.match(recurringPrompt, /Cidade Nova 4/);
});
