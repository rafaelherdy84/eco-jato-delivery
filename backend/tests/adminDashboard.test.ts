import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/server.js';
import { sheetsService } from '../src/services/sheetsService.js';
import { addDaysToIsoDate, getBelemNow } from '../src/utils/dateNormalizer.js';
import { getBillingCycleKeyForDate } from '../src/utils/billingCycle.js';

test('Dashboard Gerencial (/admin): Auth + Bloqueio por Horário + Cupons + Lavadores (Capacidade) + Agendamentos + Expiração Pix + CRM', async () => {
  const prevDbPath = sheetsService.getDemoDbPath();
  const tempDbFile = path.join(os.tmpdir(), `ecojato-admin-test-${process.pid}-${Date.now()}.json`);
  sheetsService.setDemoDbPath(tempDbFile);

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // 1. Admin HTML page renders cleanly
    const adminHtmlRes = await fetch(`${base}/admin`);
    assert.equal(adminHtmlRes.status, 200);
    const adminHtml = await adminHtmlRes.text();
    assert.match(adminHtml, /Painel Gestor — Eco Jato Delivery/);

    // 2. Protected route rejects unauthenticated request & auth/info exposes auth capabilities
    const unauthRes = await fetch(`${base}/api/admin/dashboard`);
    assert.equal(unauthRes.status, 401);

    const authInfoRes = await fetch(`${base}/api/admin/auth/info`);
    assert.equal(authInfoRes.status, 200);
    const authInfo = (await authInfoRes.json()) as Record<string, any>;
    assert.equal(typeof authInfo.googleEnabled, 'boolean');
    assert.equal(typeof authInfo.passwordEnabled, 'boolean');

    const badGoogleRes = await fetch(`${base}/api/admin/login/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'invalid-short' }),
    });
    assert.equal(badGoogleRes.status, 400);

    // 3. Login with wrong password fails, default demo password succeeds
    const badLoginRes = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(badLoginRes.status, 401);

    const loginRes = await fetch(`${base}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD || 'ecojato2026' }),
    });
    assert.equal(loginRes.status, 200);
    const { token } = (await loginRes.json()) as { token: string };
    assert.ok(token.length > 20);

    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };

    // 4. Granular slot-level blocking (15:00 only on a future date)
    const testDate = addDaysToIsoDate(getBelemNow().isoDate, 3);
    const testCycleMonth = getBillingCycleKeyForDate(testDate);
    const blockCreateRes = await fetch(`${base}/api/admin/blocks`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        data: testDate,
        periodo: '15:00',
        motivo: 'Manutenção preventiva da moto',
      }),
    });
    assert.equal(blockCreateRes.status, 201);

    const availBlockedRes = await fetch(`${base}/api/availability?date=${testDate}`);
    const availBlocked = (await availBlockedRes.json()) as Record<string, any>;
    assert.equal(availBlocked.availableSlots.includes('15:00'), false);
    assert.equal(availBlocked.availableSlots.includes('13:30'), true);
    assert.equal(availBlocked.availableSlots.includes('16:30'), true);

    // Remove the slot block and verify 15:00 reopens
    const blockDelRes = await fetch(`${base}/api/admin/blocks`, {
      method: 'DELETE',
      headers: authHeaders,
      body: JSON.stringify({ data: testDate, periodo: '15:00' }),
    });
    assert.equal(blockDelRes.status, 200);

    const availOpenRes = await fetch(`${base}/api/availability?date=${testDate}`);
    const availOpen = (await availOpenRes.json()) as Record<string, any>;
    assert.equal(availOpen.availableSlots.includes('15:00'), true);

    // 5. Coupons CRUD (create -> validate -> toggle off -> validate fails -> delete)
    const createCouponRes = await fetch(`${base}/api/admin/coupons`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        codigo: 'VIP25',
        tipo: 'FIXO',
        valor: 25,
        status: 'ativo',
      }),
    });
    assert.equal(createCouponRes.status, 201);

    const val1 = (await fetch(`${base}/api/coupons/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codigo: 'VIP25', valorBruto: 110 }),
    }).then((r) => r.json())) as Record<string, any>;
    assert.equal(val1.valid, true);
    assert.equal(val1.valorFinal, 85);

    const toggleCouponRes = await fetch(`${base}/api/admin/coupons/VIP25/toggle`, {
      method: 'PATCH',
      headers: authHeaders,
    });
    assert.equal(toggleCouponRes.status, 200);

    const val2 = (await fetch(`${base}/api/coupons/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ codigo: 'VIP25', valorBruto: 110 }),
    }).then((r) => r.json())) as Record<string, any>;
    assert.equal(val2.valid, false);

    const delCouponRes = await fetch(`${base}/api/admin/coupons/VIP25`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    assert.equal(delCouponRes.status, 200);

    // 6. Washers CRUD: add MOTO-02 and verify simultaneous slot capacity scales to 2
    const createWasherRes = await fetch(`${base}/api/admin/washers`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        Nome: 'Marcos',
        Sobrenome: 'Almeida',
        Telefone: '(91) 99999-0002',
        Email: 'marcos@ecojatodelivery.com.br',
        Moto_Modelo: 'Honda CG 160',
        Cor: 'Vermelha',
        Placa: 'QVB-9C34',
        Status: 'ativo',
      }),
    });
    assert.equal(createWasherRes.status, 201);
    const createdWasher = (await createWasherRes.json()) as { washer: { ID_Moto: string } };
    assert.equal(createdWasher.washer.ID_Moto, 'MOTO-02');

    // 7. Create two manual bookings in the SAME date & time slot (uses MOTO-01 and MOTO-02!)
    const booking1Res = await fetch(`${base}/api/admin/bookings`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        clienteNome: 'Lucas Ferreira',
        clienteWhats: '(91) 98111-2222',
        endereco: 'Av. Gentil Bittencourt, 500 - Batista Campos, Belém',
        veiculo: 'Civic Preto',
        placa: 'QVA-1A11',
        servico: 'Lavagem Padrão + Aspiração + Cera – Hatch / Sedan',
        extras: ['Cristalização de Vidros'],
        data: testDate,
        horario: '09:30',
        markAsPaid: true,
      }),
    });
    assert.equal(booking1Res.status, 201);
    const b1 = (await booking1Res.json()) as Record<string, any>;
    assert.equal(b1.confirmedImmediately, true);
    assert.equal(b1.booking.Status_OS, 'confirmado');
    assert.equal(b1.booking.Unidade_Moto, 'MOTO-01');

    const booking2Res = await fetch(`${base}/api/admin/bookings`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        clienteNome: 'Fernanda Lima',
        clienteWhats: '(91) 98222-3333',
        endereco: 'Av. Conselheiro Furtado, 900 - Cremação, Belém',
        veiculo: 'Creta Prata',
        placa: 'QVB-2B22',
        servico: 'Lavagem Padrão + Aspiração + Cera – SUV / Picape',
        extras: [],
        data: testDate,
        horario: '09:30',
        markAsPaid: false,
      }),
    });
    assert.equal(booking2Res.status, 201);
    const b2 = (await booking2Res.json()) as Record<string, any>;
    assert.equal(b2.booking.Unidade_Moto, 'MOTO-02');
    assert.equal(b2.booking.Status_OS, 'aguardando_pagamento');

    // Now slot 09:30 should be full (2/2 washers occupied)
    const dayGridRes = await fetch(`${base}/api/admin/blocks/day?date=${testDate}`, {
      headers: authHeaders,
    });
    const dayGrid = (await dayGridRes.json()) as Record<string, any>;
    const slot0930 = dayGrid.slots.find((s: Record<string, any>) => s.slot === '09:30');
    assert.equal(slot0930.bookingsCount, 2);
    assert.equal(slot0930.capacity, 2);
    assert.equal(slot0930.available, false);

    // 8. Reschedule b2 to 11:00 and test stale Pix expiration
    const patchRes = await fetch(`${base}/api/admin/bookings/${encodeURIComponent(b2.osCode)}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ horario: '11:00' }),
    });
    assert.equal(patchRes.status, 200);

    // Backdate b2 Data_Criacao to 2 hours ago and run expire-stale
    await sheetsService.updateAgendamento(b2.osCode, {
      Data_Criacao: '2026-12-13 08:00:00',
    });
    const expireRes = await fetch(`${base}/api/admin/bookings/expire-stale`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ maxAgeMinutes: 30 }),
    });
    assert.equal(expireRes.status, 200);
    const expireData = (await expireRes.json()) as Record<string, any>;
    assert.equal(expireData.expiredCount, 1);
    assert.ok(expireData.expiredOsCodes.includes(b2.osCode));

    // 9. Dashboard analytics & CRM reflects Lucas Ferreira's confirmed wash (110 + 40 = 150) + Magic Link & 4-digit OTP autofill
    const dashRes = await fetch(`${base}/api/admin/dashboard?month=${encodeURIComponent(testCycleMonth)}`, {
      headers: authHeaders,
    });
    assert.equal(dashRes.status, 200);
    const dash = (await dashRes.json()) as Record<string, any>;
    assert.equal(dash.analytics.kpis.faturamentoConfirmadoMes, 150);
    assert.equal(dash.analytics.kpis.confirmadosMes, 1);
    assert.equal(dash.analytics.kpis.lavadoresAtivos, 2);
    const lucasCrm = dash.analytics.customers.find(
      (c: Record<string, any>) => c.clienteNome === 'Lucas Ferreira' && c.totalGasto === 150
    );
    assert.ok(lucasCrm);
    assert.ok(lucasCrm.magicLink && lucasCrm.magicLink.includes('?c='));

    // 10. Customer Magic Link lookup returns Lucas Ferreira's saved profile
    const magicToken = new URL(lucasCrm.magicLink).searchParams.get('c') || '';
    const magicRes = await fetch(`${base}/api/customers/magic?c=${encodeURIComponent(magicToken)}`);
    assert.equal(magicRes.status, 200);
    const magicData = (await magicRes.json()) as Record<string, any>;
    assert.equal(magicData.profile.clienteNome, 'Lucas Ferreira');
    assert.equal(magicData.profile.veiculos[0].placa, 'QVA-1A11');

    // 11. 4-digit WhatsApp OTP flow (tolerates missing 9th digit in BR phone!)
    const otpReqRes = await fetch(`${base}/api/customers/request-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '9181112222' }), // without 9th digit -> still matches (91) 98111-2222!
    });
    assert.equal(otpReqRes.status, 200);
    const otpReq = (await otpReqRes.json()) as Record<string, any>;
    assert.ok(otpReq.demoCode && otpReq.demoCode.length === 4);

    // Wrong code fails
    const badOtpRes = await fetch(`${base}/api/customers/verify-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '(91) 98111-2222', code: '0000' }),
    });
    assert.equal(badOtpRes.status, 401);

    // Correct code succeeds and returns profile
    const goodOtpRes = await fetch(`${base}/api/customers/verify-code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '(91) 98111-2222', code: otpReq.demoCode }),
    });
    assert.equal(goodOtpRes.status, 200);
    const goodOtp = (await goodOtpRes.json()) as Record<string, any>;
    assert.equal(goodOtp.profile.clienteNome, 'Lucas Ferreira');
    assert.equal(goodOtp.profile.endereco, 'Av. Gentil Bittencourt, 500 - Batista Campos, Belém');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sheetsService.setDemoDbPath(prevDbPath);
    if (fs.existsSync(tempDbFile)) {
      fs.unlinkSync(tempDbFile);
    }
  }
});

test('Suporte a subcaminho /ecojato (iavitrini.com.br/ecojato + Cloudflare Worker + Railway healthcheck)', async () => {
  const app = createApp({ basePath: '/ecojato' });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    // 1. Railway root healthcheck continues working
    const rootHealth = await fetch(`${base}/api/health`);
    assert.equal(rootHealth.status, 200);

    // 2. Subpath healthcheck works and reports /ecojato
    const subHealthRes = await fetch(`${base}/ecojato/api/health`);
    assert.equal(subHealthRes.status, 200);
    const subHealth = (await subHealthRes.json()) as Record<string, any>;
    assert.equal(subHealth.basePath, '/ecojato');

    // 3. Public HTML at /ecojato (without trailing slash) injects basePath & rewrites assets/links
    const indexRes = await fetch(`${base}/ecojato`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert.match(indexHtml, /window\.__ECOJATO_BASE__\s*=\s*"\/ecojato"/);
    assert.match(indexHtml, /href="\/ecojato\/styles\.css"/);
    assert.match(indexHtml, /src="\/ecojato\/app\.js"/);
    assert.match(indexHtml, /href="\/ecojato\/admin"/);

    // 4. Static assets under /ecojato serve properly
    const cssRes = await fetch(`${base}/ecojato/styles.css`);
    assert.equal(cssRes.status, 200);
    const cssText = await cssRes.text();
    assert.match(cssText, /--emerald-900/);

    // 5. Admin dashboard at /ecojato/admin injects basePath & rewrites admin assets
    const adminRes = await fetch(`${base}/ecojato/admin`);
    assert.equal(adminRes.status, 200);
    const adminHtml = await adminRes.text();
    assert.match(adminHtml, /window\.__ECOJATO_BASE__\s*=\s*"\/ecojato"/);
    assert.match(adminHtml, /href="\/ecojato\/admin\.css"/);
    assert.match(adminHtml, /src="\/ecojato\/admin\.js"/);
    assert.match(adminHtml, /href="\/ecojato\/"/);

    // 6. API under /ecojato works and unknown API route returns JSON 404 (not HTML)
    const catalogRes = await fetch(`${base}/ecojato/api/catalog`);
    assert.equal(catalogRes.status, 200);

    const notFoundApi = await fetch(`${base}/ecojato/api/rota-inexistente`);
    assert.equal(notFoundApi.status, 404);
    const notFoundBody = (await notFoundApi.json()) as Record<string, any>;
    assert.ok(notFoundBody.error);

    // 7. Reverse proxy stripping prefix with X-Forwarded-Prefix also works
    const forwardedRes = await fetch(`${base}/`, {
      headers: { 'X-Forwarded-Prefix': '/ecojato' },
    });
    assert.equal(forwardedRes.status, 200);
    const forwardedHtml = await forwardedRes.text();
    assert.match(forwardedHtml, /window\.__ECOJATO_BASE__\s*=\s*"\/ecojato"/);

    // 8. WhatsApp webhook ignores automated OTP / Instagram verification codes
    const otpWebhookRes = await fetch(`${base}/ecojato/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        data: {
          key: {
            id: 'OTP-MSG-1',
            fromMe: false,
            remoteJid: '78971597271125@lid',
            remoteJidAlt: '447710173736@s.whatsapp.net',
          },
          message: {
            conversation: '71919 é seu código do Instagram. Não compartilhe.',
          },
        },
      }),
    });
    assert.equal(otpWebhookRes.status, 200);
    const otpBody = (await otpWebhookRes.json()) as Record<string, any>;
    assert.equal(otpBody.ignored, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
