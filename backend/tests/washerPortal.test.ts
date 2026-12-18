import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  getBillingCycleKeyForDate,
  getBillingCycleRange,
  getLastBusinessDayOfMonth,
  isBrazilianBusinessDay,
} from '../src/utils/billingCycle.js';
import { addDaysToIsoDate } from '../src/utils/dateNormalizer.js';
import { signWasherMagicToken } from '../src/utils/washerAuth.js';
import { createApp } from '../src/server.js';
import { sheetsService } from '../src/services/sheetsService.js';
import { sendDailyWasherBriefings } from '../src/services/schedulerService.js';
import { notificationService } from '../src/services/notificationService.js';

// 1x1 PNG pixel encoded as valid image data URL
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('Ciclo mensal fechando no último dia útil: sem lacunas, sem sobreposição e respeitando feriados/fins de semana', () => {
  // Janeiro 2027: 30=Sab, 31=Dom -> último dia útil = sexta 29/01/2027
  assert.equal(getLastBusinessDayOfMonth(2027, 1), '2027-01-29');
  assert.equal(getBillingCycleKeyForDate('2027-01-29'), '2027-01');
  assert.equal(getBillingCycleKeyForDate('2027-01-30'), '2027-02');
  assert.equal(getBillingCycleKeyForDate('2027-01-31'), '2027-02');

  const feb2027 = getBillingCycleRange('2027-02');
  assert.equal(feb2027.startDate, '2027-01-30');
  assert.equal(feb2027.endDate, '2027-02-26'); // 27=Sab, 28=Dom

  // Novembro 2025: 29=Sab, 30=Dom -> último dia útil = sexta 28/11/2025
  assert.equal(getLastBusinessDayOfMonth(2025, 11), '2025-11-28');

  // Feriado nacional fixo (25/12) não é dia útil
  assert.equal(isBrazilianBusinessDay('2026-12-25'), false);
  assert.equal(getLastBusinessDayOfMonth(2026, 12), '2026-12-31');

  // Verificar continuidade perfeita em 12 meses consecutivos de 2027
  for (let m = 1; m <= 11; m += 1) {
    const curr = getBillingCycleRange(`2027-${String(m).padStart(2, '0')}`);
    const next = getBillingCycleRange(`2027-${String(m + 1).padStart(2, '0')}`);
    assert.equal(addDaysToIsoDate(curr.endDate, 1), next.startDate);
    assert.equal(getBillingCycleKeyForDate(curr.endDate), curr.cycleKey);
    assert.equal(getBillingCycleKeyForDate(next.startDate), next.cycleKey);
  }
});

test('Ecossistema Completo do Lavador: Login OTP/Magic, 4+4 Fotos Obrigatórias, Extras Pix com Comissão Imediata, Resumo 07:50 e WhatsApp Lavador', async () => {
  const prevDbPath = sheetsService.getDemoDbPath();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecojato-washer-test-'));
  const tempDbFile = path.join(tempDir, 'demo-db.json');
  sheetsService.setDemoDbPath(tempDbFile);

  const app = createApp({ basePath: '/ecojato' });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/ecojato`;

    // 1. HTML do Painel do Lavador sob subcaminho /ecojato
    const panelRes = await fetch(`${base}/lavador`);
    assert.equal(panelRes.status, 200);
    const panelHtml = await panelRes.text();
    assert.match(panelHtml, /Painel do Lavador — Eco Jato Delivery/);
    assert.match(panelHtml, /href="\/ecojato\/lavador\.css"/);
    assert.match(panelHtml, /src="\/ecojato\/lavador\.js"/);

    // 2. Autenticação via OTP 4 dígitos (MOTO-01 tem telefone 5591999990001)
    const otpReqRes = await fetch(`${base}/api/washer/auth/request-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '(91) 99999-0001' }),
    });
    assert.equal(otpReqRes.status, 200);
    const otpReq = (await otpReqRes.json()) as Record<string, any>;
    assert.equal(otpReq.idMoto, 'MOTO-01');
    assert.ok(otpReq.demoCode && otpReq.demoCode.length === 4);

    const otpVerifyRes = await fetch(`${base}/api/washer/auth/verify-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9199990001', code: otpReq.demoCode }), // tolera falta do 9º dígito!
    });
    assert.equal(otpVerifyRes.status, 200);
    const authData = (await otpVerifyRes.json()) as Record<string, any>;
    assert.ok(authData.token && authData.token.length > 20);

    // Também validar acesso por Magic Link assinado
    const magicToken = signWasherMagicToken('MOTO-01');
    const magicRes = await fetch(`${base}/api/washer/auth/magic?w=${encodeURIComponent(magicToken)}`);
    assert.equal(magicRes.status, 200);
    const magicAuth = (await magicRes.json()) as Record<string, any>;
    assert.equal(magicAuth.washer.ID_Moto, 'MOTO-01');

    const washerHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${authData.token}`,
    };

    // 3. Criar e confirmar um agendamento -> lavador recebe notificação no WhatsApp!
    const availRes = await fetch(`${base}/api/availability?date=amanha`);
    const avail = (await availRes.json()) as Record<string, any>;
    const bookingRes = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Bruno Monteiro',
        clienteWhats: '(91) 98444-5555',
        endereco: 'Av. Magalhães Barata, 800 - Nazaré, Belém',
        veiculo: 'Honda Civic Prata',
        placa: 'QVC-3D45',
        servico: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
        extras: [],
        data: avail.date,
        horario: avail.availableSlots[0],
      }),
    });
    assert.equal(bookingRes.status, 201);
    const created = (await bookingRes.json()) as Record<string, any>;
    const osCode: string = created.osCode;

    const outboxBefore = notificationService.getOutboxLog().length;
    const confirmRes = await fetch(`${base}/api/demo/confirm-pix/${encodeURIComponent(osCode)}`, {
      method: 'POST',
    });
    assert.equal(confirmRes.status, 200);

    // Verifica que o lavador MOTO-01 recebeu WhatsApp e e-mail de novo agendamento SEM expor telefone do cliente
    const newOutbox = notificationService.getOutboxLog().slice(outboxBefore);
    const washerNotif = newOutbox.find(
      (m) => m.channel === 'whatsapp' && m.to === '5591999990001' && m.body.includes(osCode)
    );
    assert.ok(washerNotif, 'Lavador deve receber WhatsApp ao confirmar novo agendamento');
    assert.match(washerNotif.body, /4 fotos ANTES/);
    assert.match(washerNotif.body, /\/lavador\?w=/);
    assert.doesNotMatch(washerNotif.body, /98444/);

    const washerEmail = newOutbox.find((m) => m.channel === 'email' && m.body.includes(osCode));
    assert.ok(washerEmail);
    assert.doesNotMatch(washerEmail.body, /98444/);

    const confirmBody = (await confirmRes.json()) as Record<string, any>;
    assert.doesNotMatch(confirmBody.calendarEvent.description, /98444/);

    // Agenda do lavador NÃO expõe Cliente_Whats em nenhum campo
    const schedRes = await fetch(`${base}/api/washer/schedule`, { headers: washerHeaders });
    assert.equal(schedRes.status, 200);
    const schedText = await schedRes.text();
    assert.doesNotMatch(schedText, /98444/);
    assert.doesNotMatch(schedText, /Cliente_Whats/);

    // Lavador pode avisar chegada pelo WhatsApp oficial da Eco Jato sem ver telefone do cliente
    const outboxBeforeArrival = notificationService.getOutboxLog().length;
    const arrivalRes = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/notify-arrival`, {
      method: 'POST',
      headers: washerHeaders,
    });
    assert.equal(arrivalRes.status, 200);
    const arrivalMsgs = notificationService.getOutboxLog().slice(outboxBeforeArrival);
    assert.ok(
      arrivalMsgs.some((m) => m.channel === 'whatsapp' && m.to === '5591984445555' && m.body.includes('chegou')),
      'Eco Jato deve avisar chegada diretamente ao cliente pelo WhatsApp oficial'
    );

    // 4. Tentar concluir OS SEM fotos -> bloqueado (400 PHOTOS_REQUIRED)
    const failComplete0 = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/status`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ status: 'concluido' }),
    });
    assert.equal(failComplete0.status, 400);
    const failBody0 = (await failComplete0.json()) as Record<string, any>;
    assert.equal(failBody0.code, 'PHOTOS_REQUIRED');
    assert.equal(failBody0.photoSummary.beforeCount, 0);
    assert.equal(failBody0.photoSummary.afterCount, 0);

    // 5. Subir 4 fotos ANTES e 3 fotos DEPOIS -> ainda bloqueado!
    let lastPhotoUrl = '';
    for (let i = 0; i < 4; i += 1) {
      const up = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/photos`, {
        method: 'POST',
        headers: washerHeaders,
        body: JSON.stringify({ stage: 'before', imageDataUrl: TINY_PNG_DATA_URL }),
      });
      assert.equal(up.status, 201);
      const upData = (await up.json()) as Record<string, any>;
      lastPhotoUrl = upData.photo.relativeUrl;
    }
    for (let i = 0; i < 3; i += 1) {
      const up = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/photos`, {
        method: 'POST',
        headers: washerHeaders,
        body: JSON.stringify({ stage: 'after', imageDataUrl: TINY_PNG_DATA_URL }),
      });
      assert.equal(up.status, 201);
    }

    // Verificar serving da foto salva em disco
    const imgRes = await fetch(`${base}${lastPhotoUrl}`);
    assert.equal(imgRes.status, 200);
    assert.match(imgRes.headers.get('content-type') || '', /image\/png/);

    const failComplete7 = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/status`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ status: 'concluido' }),
    });
    assert.equal(failComplete7.status, 400);

    // 6. Vender Extras em Campo pelo painel (Couro R$ 50 / R$ 15 comm + Vidros R$ 40 / R$ 12 comm = R$ 90 / R$ 27 comm)
    const outboxBeforeExtra = notificationService.getOutboxLog().length;
    const createExtraRes = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/extras`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({
        extras: ['hidratacao_couro', 'cristalizacao_vidros'],
      }),
    });
    assert.equal(createExtraRes.status, 201);
    const createdExtra = (await createExtraRes.json()) as Record<string, any>;
    const extraId: string = createdExtra.extraCharge.id;
    assert.ok(extraId.startsWith('EXT-'));
    assert.equal(createdExtra.extraCharge.valorTotal, 90);
    assert.equal(createdExtra.extraCharge.comissaoLavador, 27);
    assert.equal(createdExtra.sentWhatsApp, true);
    // Privacidade: API do lavador NÃO retorna telefone do cliente nem chave copia-e-cola (enviados direto pela Eco Jato)
    assert.equal(createdExtra.extraCharge.clienteWhats, undefined);
    assert.equal(createdExtra.extraCharge.pixCopiaCola, undefined);

    // Verifica que o WhatsApp oficial da Eco Jato enviou link + chave Pix direto para o cliente!
    const extraWaMsgs = notificationService
      .getOutboxLog()
      .slice(outboxBeforeExtra)
      .filter((m) => m.channel === 'whatsapp' && m.to === '5591984445555');
    assert.equal(extraWaMsgs.length, 2, 'Eco Jato deve enviar link oficial + chave Pix isolada ao cliente');
    assert.match(extraWaMsgs[0].body, new RegExp(`/pagar-extra/${extraId}`));
    assert.match(extraWaMsgs[1].body, /ECO JATO DELIVERY/);

    // Página pública e API do checkout extra
    const payPageRes = await fetch(`${base}/pagar-extra/${encodeURIComponent(extraId)}`);
    assert.equal(payPageRes.status, 200);
    const payApiRes = await fetch(`${base}/api/public/extras/${encodeURIComponent(extraId)}`);
    assert.equal(payApiRes.status, 200);
    const payApi = (await payApiRes.json()) as Record<string, any>;
    assert.equal(payApi.extra.statusPagamento, 'aguardando_pagamento');
    assert.equal(payApi.extra.valorTotal, 90);

    // Confirmar pagamento Pix do Extra (comissão imediata já na 1ª lavagem!)
    const payConfirmRes = await fetch(
      `${base}/api/demo/confirm-extra-pix/${encodeURIComponent(extraId)}`,
      { method: 'POST' }
    );
    assert.equal(payConfirmRes.status, 200);
    const payConfirmed = (await payConfirmRes.json()) as Record<string, any>;
    assert.equal(payConfirmed.extraCharge.statusPagamento, 'pago');
    assert.equal(payConfirmed.record.Valor_Total, 160); // 70 base + 90 extras!

    // 7. Subir 4ª foto DEPOIS -> agora Concluir OS é liberado!
    const up8 = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/photos`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ stage: 'after', imageDataUrl: TINY_PNG_DATA_URL }),
    });
    assert.equal(up8.status, 201);

    const okComplete = await fetch(`${base}/api/washer/os/${encodeURIComponent(osCode)}/status`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ status: 'concluido' }),
    });
    assert.equal(okComplete.status, 200);
    const completedBody = (await okComplete.json()) as Record<string, any>;
    assert.equal(completedBody.booking.Status_OS, 'concluido');

    // 8. Extrato do ciclo mensal mostra comissão imediata de R$ 27,00 mesmo dentro da Meta 50 (e zero telefone cliente!)
    const cycleRes = await fetch(`${base}/api/washer/cycle`, { headers: washerHeaders });
    assert.equal(cycleRes.status, 200);
    const cycleRaw = await cycleRes.text();
    assert.doesNotMatch(cycleRaw, /98444/);
    const cycleData = JSON.parse(cycleRaw) as Record<string, any>;
    assert.equal(cycleData.report.confirmedWashesCount, 1);
    assert.equal(cycleData.report.completedWashesCount, 1);
    assert.equal(cycleData.report.washBaseCommissionTotal, 0);
    assert.equal(cycleData.report.fieldExtrasCommissionTotal, 27);
    assert.equal(cycleData.report.totalCommissionToReceive, 27);
    assert.ok(cycleData.report.cycle.closingDateBR);

    // 9. Resumo diário 07:50 idempotente (e sem telefone do cliente!)
    const outboxBeforeBrief = notificationService.getOutboxLog().length;
    const refDate = new Date(`${avail.date}T10:50:00.000Z`); // 07:50 Belém
    const brief1 = await sendDailyWasherBriefings({ referenceDate: refDate, force: false });
    assert.equal(brief1.skipped, false);
    assert.equal(brief1.sentCount, 1);
    assert.equal(brief1.results[0].bookingsCount, 1);
    const briefMsg = notificationService.getOutboxLog().slice(outboxBeforeBrief)[0];
    assert.ok(briefMsg);
    assert.doesNotMatch(briefMsg.body, /98444/);

    const brief2 = await sendDailyWasherBriefings({ referenceDate: refDate, force: false });
    assert.equal(brief2.skipped, true);

    // 10. Webhook WhatsApp: mensagem do lavador vai para Canal do Lavador (NÃO para IA de vendas!)
    const waWasherRes = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          key: {
            id: 'WASHER-MSG-1',
            fromMe: false,
            remoteJid: '559199990001@s.whatsapp.net', // sem 9º dígito -> ainda identifica MOTO-01!
          },
          message: { conversation: 'comissao' },
        },
      }),
    });
    assert.equal(waWasherRes.status, 200);
    const waWasher = (await waWasherRes.json()) as Record<string, any>;
    assert.equal(waWasher.mode, 'washer');
    assert.equal(waWasher.idMoto, 'MOTO-01');
    assert.equal(waWasher.action, 'cycle_report');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sheetsService.setDemoDbPath(prevDbPath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Agendar sem pagar (cobrança automática ao sair/chegar) + Pós-pago exclusivo novos clientes (chave /admin)', async () => {
  const prevDbPath = sheetsService.getDemoDbPath();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecojato-deferred-test-'));
  const tempDbFile = path.join(tempDir, 'demo-db.json');
  sheetsService.setDemoDbPath(tempDbFile);

  const app = createApp({ basePath: '/ecojato' });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}/ecojato`;

    // Login lavador (magic) & admin
    const magicToken = signWasherMagicToken('MOTO-01');
    const washerAuth = (await fetch(`${base}/api/washer/auth/magic?w=${encodeURIComponent(magicToken)}`).then((r) =>
      r.json()
    )) as { token: string };
    const washerHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${washerAuth.token}`,
    };

    const adminLogin = (await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD || 'ecojato2026' }),
    }).then((r) => r.json())) as { token: string };
    const adminHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminLogin.token}`,
    };

    const avail = (await fetch(`${base}/api/availability?date=amanha`).then((r) => r.json())) as Record<
      string,
      any
    >;

    // 1. Cliente agenda SEM PAGAR agora (paymentMode: antes_servico)
    const deferredRes = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Camila Duarte',
        clienteWhats: '(91) 98333-1111',
        endereco: 'Av. Braz de Aguiar, 200 - Nazaré, Belém',
        veiculo: 'VW T-Cross Branco',
        placa: 'QVD-1A22',
        servico: 'Lavagem Padrão + Aspiração + Cera – SUV / Picape',
        extras: [],
        data: avail.date,
        horario: avail.availableSlots[0],
        paymentMode: 'antes_servico',
      }),
    });
    assert.equal(deferredRes.status, 201);
    const deferred = (await deferredRes.json()) as Record<string, any>;
    assert.equal(deferred.paymentMode, 'antes_servico');
    assert.equal(deferred.pix, null);
    assert.equal(deferred.booking.Status_OS, 'confirmado');
    assert.equal(deferred.booking.Status_Pagamento, 'pendente_no_local');

    // Ainda não deve contar como lavagem paga na Meta 50!
    const cycleBeforePay = (await fetch(`${base}/api/washer/cycle`, { headers: washerHeaders }).then((r) =>
      r.json()
    )) as Record<string, any>;
    assert.equal(cycleBeforePay.report.confirmedWashesCount, 0);

    // 2. Lavador clica em "A Caminho" -> Eco Jato dispara Pix oficial automaticamente pelo WhatsApp!
    const outboxBeforeEnRoute = notificationService.getOutboxLog().length;
    const enRouteRes = await fetch(`${base}/api/washer/os/${encodeURIComponent(deferred.osCode)}/status`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ status: 'em_deslocamento' }),
    });
    assert.equal(enRouteRes.status, 200);
    const enRoute = (await enRouteRes.json()) as Record<string, any>;
    assert.equal(enRoute.chargeSent, true);

    const enRouteMsgs = notificationService
      .getOutboxLog()
      .slice(outboxBeforeEnRoute)
      .filter((m) => m.channel === 'whatsapp' && m.to === '5591983331111');
    assert.ok(enRouteMsgs.some((m) => m.body.includes(`/pagar/${deferred.osCode}`)));
    assert.ok(enRouteMsgs.some((m) => m.body.includes('ECO JATO DELIVERY')));

    // Página pública /pagar/:osCode e API respondem 200
    const payHtmlRes = await fetch(`${base}/pagar/${encodeURIComponent(deferred.osCode)}`);
    assert.equal(payHtmlRes.status, 200);
    const payApiRes = await fetch(`${base}/api/public/bookings/${encodeURIComponent(deferred.osCode)}/payment`);
    assert.equal(payApiRes.status, 200);
    const payApi = (await payApiRes.json()) as Record<string, any>;
    assert.equal(payApi.booking.valorTotal, 130);
    assert.ok(payApi.booking.pixCopiaCola.length > 20);

    // 3. Cliente paga Pix -> Status_Pagamento vira pago, preserva em_deslocamento, e conta na Meta 50!
    const confirmPay = await fetch(`${base}/api/demo/confirm-pix/${encodeURIComponent(deferred.osCode)}`, {
      method: 'POST',
    });
    assert.equal(confirmPay.status, 200);
    const confirmPayData = (await confirmPay.json()) as Record<string, any>;
    assert.equal(confirmPayData.record.Status_Pagamento, 'pago');
    assert.equal(confirmPayData.record.Status_OS, 'em_deslocamento');

    // 4. Camila (agora cliente recorrente!) tenta apos_lavagem -> bloqueado!
    const returningPostpaid = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Camila Duarte',
        clienteWhats: '(91) 98333-1111',
        endereco: 'Av. Braz de Aguiar, 200 - Nazaré, Belém',
        veiculo: 'VW T-Cross Branco',
        placa: 'QVD-1A22',
        servico: 'Lavagem Padrão + Aspiração – SUV / Picape',
        data: avail.date,
        horario: avail.availableSlots[1],
        paymentMode: 'apos_lavagem',
      }),
    });
    assert.equal(returningPostpaid.status, 400);

    // 5. Novo cliente (Diego) escolhe pagar APÓS a lavagem (1ª lavagem!)
    const eligNew = (await fetch(`${base}/api/customers/eligibility?phone=91987772222`).then((r) =>
      r.json()
    )) as Record<string, any>;
    assert.equal(eligNew.postpaidEligible, true);

    const postpaidRes = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Diego Nogueira',
        clienteWhats: '(91) 98777-2222',
        endereco: 'Rua dos Mundurucus, 1500 - Batista Campos, Belém',
        veiculo: 'Onix Prata',
        placa: 'QVE-9B88',
        servico: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
        data: avail.date,
        horario: avail.availableSlots[1],
        paymentMode: 'apos_lavagem',
      }),
    });
    assert.equal(postpaidRes.status, 201);
    const postpaid = (await postpaidRes.json()) as Record<string, any>;
    assert.equal(postpaid.booking.Status_Pagamento, 'pos_pago_pendente');

    // Ao sair a caminho no pós-pago, NÃO cobra antes!
    const enRoutePost = (await fetch(`${base}/api/washer/os/${encodeURIComponent(postpaid.osCode)}/status`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ status: 'em_deslocamento' }),
    }).then((r) => r.json())) as Record<string, any>;
    assert.equal(enRoutePost.chargeSent, false);

    // Sobe 4 fotos antes + 4 depois e conclui -> dispara Pix oficial pós-lavagem automaticamente!
    for (let i = 0; i < 4; i += 1) {
      await fetch(`${base}/api/washer/os/${encodeURIComponent(postpaid.osCode)}/photos`, {
        method: 'POST',
        headers: washerHeaders,
        body: JSON.stringify({ stage: 'before', imageDataUrl: TINY_PNG_DATA_URL }),
      });
      await fetch(`${base}/api/washer/os/${encodeURIComponent(postpaid.osCode)}/photos`, {
        method: 'POST',
        headers: washerHeaders,
        body: JSON.stringify({ stage: 'after', imageDataUrl: TINY_PNG_DATA_URL }),
      });
    }

    const outboxBeforePostComplete = notificationService.getOutboxLog().length;
    const completePost = (await fetch(`${base}/api/washer/os/${encodeURIComponent(postpaid.osCode)}/status`, {
      method: 'POST',
      headers: washerHeaders,
      body: JSON.stringify({ status: 'concluido' }),
    }).then((r) => r.json())) as Record<string, any>;
    assert.equal(completePost.chargeSent, true);
    const postChargeMsgs = notificationService
      .getOutboxLog()
      .slice(outboxBeforePostComplete)
      .filter((m) => m.channel === 'whatsapp' && m.to === '5591987772222');
    assert.ok(postChargeMsgs.some((m) => m.body.includes(`/pagar/${postpaid.osCode}`)));

    // 6. Gestor desliga a chave de pós-pago no /admin -> novos clientes não podem mais escolher apos_lavagem!
    const toggleOff = await fetch(`${base}/api/admin/settings`, {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ allowPostpaidForNewCustomers: false }),
    });
    assert.equal(toggleOff.status, 200);

    const blockedPostpaid = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clienteNome: 'Outro Cliente Novo',
        clienteWhats: '(91) 98666-3333',
        endereco: 'Av. Gentil Bittencourt, 100 - Belém',
        veiculo: 'HB20 Cinza',
        placa: 'QVF-4C55',
        servico: 'Lavagem Padrão + Aspiração – Hatch / Sedan',
        data: avail.date,
        horario: avail.availableSlots[2],
        paymentMode: 'apos_lavagem',
      }),
    });
    assert.equal(blockedPostpaid.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sheetsService.setDemoDbPath(prevDbPath);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
