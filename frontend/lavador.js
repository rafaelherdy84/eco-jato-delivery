(() => {
  const TOKEN_KEY = 'ecojato_washer_token';
  const API_BASE = String(window.__ECOJATO_BASE__ || '').replace(/\/+$/, '');

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    demoMode: false,
    washer: null,
    todayIso: '',
    requiredPhotos: 4,
    fieldExtrasCatalog: [],
    activeTab: 'schedule',
    schedule: { today: [], upcoming: [], recentPast: [] },
    selectedCycle: '',
    cycleReport: null,
    highlightOs: '',
    pendingPhotoTarget: null, // { osCode, stage }
    activeExtraOs: null,
    activeExtraCharge: null,
    activeExtraUrl: '',
    extraPollTimer: null,
    pendingOtpPhone: '',
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBRL(value) {
    return Number(value || 0).toLocaleString('pt-BR', {
      style: 'currency',
      currency: 'BRL',
    });
  }

  function formatISOToBR(iso) {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso || '-';
    const [y, m, d] = iso.split('-');
    return `${d}/${m}/${y}`;
  }

  function showToast(message, type = 'success') {
    const container = $('washer-toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type === 'error' ? 'error' : ''}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  async function api(path, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
    const res = await fetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if ((res.status === 401 || (res.status === 403 && data.code === 'WASHER_INACTIVE')) && !path.includes('/auth/')) {
      logout(false);
      if (data.code === 'WASHER_INACTIVE' && $('washer-login-error')) {
        $('washer-login-error').textContent = data.error || 'Seu acesso foi desativado pela gestão.';
        $('washer-login-error').classList.remove('hidden');
      }
      throw new Error(data.error || 'Sessão expirada. Entre novamente.');
    }
    if (!res.ok) {
      const err = new Error(data.error || `Erro HTTP ${res.status}`);
      err.data = data;
      throw err;
    }
    return data;
  }

  // ===========================================================================
  // Image Compression (<canvas> JPEG max 1280px, quality 0.78)
  // ===========================================================================

  async function compressImageFile(file, maxWidth = 1280, quality = 0.78) {
    // Usa createImageBitmap quando disponível (muito mais leve em RAM para fotos 10-12MB em celulares Android)
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(file);
      try {
        let { width, height } = bitmap;
        if (width > maxWidth || height > maxWidth) {
          if (width >= height) {
            height = Math.round((height * maxWidth) / width);
            width = maxWidth;
          } else {
            width = Math.round((width * maxWidth) / height);
            height = maxWidth;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0, width, height);
        return canvas.toDataURL('image/jpeg', quality);
      } finally {
        bitmap.close?.();
      }
    }

    return new Promise((resolve, reject) => {
      const objectUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('Imagem inválida ou corrompida.'));
      };
      img.onload = () => {
        try {
          let { width, height } = img;
          if (width > maxWidth || height > maxWidth) {
            if (width >= height) {
              height = Math.round((height * maxWidth) / width);
              width = maxWidth;
            } else {
              width = Math.round((width * maxWidth) / height);
              height = maxWidth;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, width, height);
          resolve(canvas.toDataURL('image/jpeg', quality));
        } finally {
          URL.revokeObjectURL(objectUrl);
        }
      };
      img.src = objectUrl;
    });
  }

  // ===========================================================================
  // Auth & Boot
  // ===========================================================================

  function showLogin() {
    $('washer-app').classList.add('hidden');
    $('washer-login-screen').classList.remove('hidden');
  }

  function showApp() {
    $('washer-login-screen').classList.add('hidden');
    $('washer-app').classList.remove('hidden');
  }

  function logout(notify = true) {
    stopExtraPolling();
    state.token = '';
    state.washer = null;
    localStorage.removeItem(TOKEN_KEY);
    showLogin();
    if (notify) showToast('Você saiu do Painel do Lavador.');
  }

  async function bootAuthenticated() {
    try {
      const me = await api('/api/washer/me');
      state.washer = me.washer;
      state.demoMode = Boolean(me.demoMode);
      state.todayIso = me.todayIso;
      state.requiredPhotos = me.requiredPhotosPerStage || 4;
      state.fieldExtrasCatalog = me.fieldExtrasCatalog || [];
      if (!state.selectedCycle && me.currentCycle?.cycleKey) {
        state.selectedCycle = me.currentCycle.cycleKey;
        $('cycle-month-input').value = state.selectedCycle;
      }

      const fullName = `${me.washer.Nome} ${me.washer.Sobrenome || ''}`.trim();
      $('washer-name-label').textContent = fullName;
      $('washer-moto-label').textContent = `${me.washer.ID_Moto} • ${me.washer.Moto_Modelo} ${me.washer.Cor || ''}`.trim();

      showApp();
      await Promise.all([loadSchedule(), loadCycleReport()]);

      if (state.highlightOs) {
        setTimeout(() => {
          const safeOs =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(state.highlightOs)
              : state.highlightOs.replace(/[^A-Za-z0-9_-]/g, '');
          const card = safeOs ? document.querySelector(`[data-os-card="${safeOs}"]`) : null;
          if (card) {
            card.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
        }, 250);
      }
    } catch {
      showLogin();
    }
  }

  async function tryMagicLoginFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const magicToken = params.get('w');
    const osParam = params.get('os');
    if (osParam) {
      state.highlightOs = osParam.trim().toUpperCase();
    }

    if (!magicToken) return false;

    $('magic-loading-box').classList.remove('hidden');
    $('washer-login-error').classList.add('hidden');
    try {
      const res = await api(`/api/washer/auth/magic?w=${encodeURIComponent(magicToken)}`);
      state.token = res.token;
      localStorage.setItem(TOKEN_KEY, res.token);

      // Clean token from URL bar while keeping clean path
      const cleanUrl = window.location.pathname;
      window.history.replaceState({}, '', cleanUrl);

      await bootAuthenticated();
      showToast(`Bem-vindo, ${res.washer?.Nome || 'lavador'}!`);
      return true;
    } catch (err) {
      $('washer-login-error').textContent =
        err.message || 'Link direto inválido ou expirado. Entre com seu WhatsApp abaixo.';
      $('washer-login-error').classList.remove('hidden');
      return false;
    } finally {
      $('magic-loading-box').classList.add('hidden');
    }
  }

  // ===========================================================================
  // Tabs
  // ===========================================================================

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.bnav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.washerTab === tab);
    });
    $('view-schedule').classList.toggle('active', tab === 'schedule');
    $('view-cycle').classList.toggle('active', tab === 'cycle');
    if (tab === 'cycle') {
      loadCycleReport();
    }
  }

  // ===========================================================================
  // Schedule Loading & Rendering
  // ===========================================================================

  async function loadSchedule() {
    try {
      const data = await api('/api/washer/schedule');
      state.todayIso = data.todayIso || state.todayIso;
      state.schedule = {
        today: data.today || [],
        upcoming: data.upcoming || [],
        recentPast: data.recentPast || [],
      };
      renderSchedule();
    } catch (err) {
      showToast(err.message || 'Erro ao carregar agenda.', 'error');
    }
  }

  function statusBadgeLabel(st) {
    if (st === 'confirmado') return '🟢 Confirmado';
    if (st === 'em_deslocamento') return '🛵 A Caminho';
    if (st === 'concluido') return '✅ Concluído';
    if (st === 'aguardando_pagamento') return '⏳ Aguardando Pix';
    return st;
  }

  function renderPhotoStageSlots(booking, stage) {
    const req = booking.requiredPerStage || state.requiredPhotos || 4;
    const isCompleted = booking.Status_OS === 'concluido';
    const stagePhotos = (booking.photos || []).filter((p) => p.stage === stage);

    const cells = [];
    for (let i = 0; i < Math.max(req, stagePhotos.length); i += 1) {
      const photo = stagePhotos[i];
      if (photo) {
        const imgUrl = `${API_BASE}${photo.relativeUrl}`;
        cells.push(`
          <div class="photo-slot filled">
            <img src="${escapeHtml(imgUrl)}" alt="${stage === 'before' ? 'Antes' : 'Depois'} ${i + 1}"
              data-zoom-photo="${escapeHtml(imgUrl)}"
              data-zoom-caption="${escapeHtml(`${booking.ID_OS} — ${stage === 'before' ? 'ANTES' : 'DEPOIS'} #${i + 1}`)}" />
            ${
              !isCompleted
                ? `<button type="button" class="photo-del-btn" data-del-photo="${escapeHtml(photo.id)}" data-os="${escapeHtml(booking.ID_OS)}" title="Remover foto">×</button>`
                : ''
            }
          </div>
        `);
      } else if (!isCompleted && i === stagePhotos.length) {
        cells.push(`
          <button type="button" class="photo-slot add-btn" data-upload-photo="${escapeHtml(booking.ID_OS)}" data-stage="${stage}" title="Tirar ou enviar foto">
            <span>📷</span>
          </button>
        `);
      } else {
        cells.push(`<div class="photo-slot">${i + 1}</div>`);
      }
    }

    // Allow uploading extra photos beyond 4 if not completed
    if (!isCompleted && stagePhotos.length >= req && stagePhotos.length < 8) {
      cells.push(`
        <button type="button" class="photo-slot add-btn" data-upload-photo="${escapeHtml(booking.ID_OS)}" data-stage="${stage}" title="Adicionar outra foto">
          <span>+</span>
        </button>
      `);
    }

    return cells.join('');
  }

  function renderOsCard(b, showDate = false) {
    const req = b.requiredPerStage || state.requiredPhotos || 4;
    const beforeOk = b.beforePhotosCount >= req;
    const afterOk = b.afterPhotosCount >= req;
    const isCompleted = b.Status_OS === 'concluido';
    const isHighlighted = state.highlightOs && b.ID_OS === state.highlightOs;

    const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(b.Endereco || '')}`;

    const fieldExtrasHtml =
      b.fieldExtras && b.fieldExtras.length > 0
        ? `
          <div class="field-extras-list">
            ${b.fieldExtras
              .map(
                (ex) => `
                <div class="field-extra-pill ${ex.statusPagamento === 'pago' ? 'paid' : ''}">
                  <div>
                    <strong>✨ ${escapeHtml(ex.extras.join(', '))}</strong>
                    <div class="sub-text">
                      ${formatBRL(ex.valorTotal)} • Sua comissão: <strong>${formatBRL(ex.comissaoLavador)}</strong>
                    </div>
                  </div>
                  ${
                    ex.statusPagamento === 'pago'
                      ? `<span class="status-chip concluido">✅ Pago</span>`
                      : `<button type="button" class="btn btn-outline btn-sm" data-open-existing-extra="${escapeHtml(ex.id)}" data-os="${escapeHtml(b.ID_OS)}">🔗 Pix</button>`
                  }
                </div>
              `
              )
              .join('')}
          </div>
        `
        : '';

    const missingBefore = Math.max(0, req - b.beforePhotosCount);
    const missingAfter = Math.max(0, req - b.afterPhotosCount);
    const completeBtnLabel = b.readyToComplete
      ? '✅ Concluir Lavagem'
      : `🔒 Concluir (faltam ${missingBefore} antes • ${missingAfter} depois)`;

    const payLower = String(b.Status_Pagamento || '').toLowerCase();
    const isOsPaid = payLower === 'pago' || payLower === 'approved';
    const isPostpaid = b.paymentMode === 'apos_lavagem' || payLower === 'pos_pago_pendente';
    const payPillHtml = isOsPaid
      ? `<span class="status-chip concluido">✅ Pix da OS Pago</span>`
      : isPostpaid
        ? `<span class="status-chip em_deslocamento">✨ Pós-pago 1ª lavagem (cobrar ao concluir)</span>`
        : `<span class="status-chip aguardando_pagamento">💳 Pix pendente (${b.chargeSentAt ? 'cobrança enviada' : 'enviar antes de iniciar'})</span>`;

    return `
      <article class="os-card ${isHighlighted ? 'highlighted' : ''}" data-os-card="${escapeHtml(b.ID_OS)}">
        <div class="os-card-top">
          <div class="os-time-pill">
            <span>🕒 ${showDate ? `${formatISOToBR(b.Data_Servico)} • ` : ''}${escapeHtml(b.Horario)}</span>
            <span class="os-code-tag">${escapeHtml(b.ID_OS)}</span>
          </div>
          <span class="status-chip ${escapeHtml(b.Status_OS)}">${statusBadgeLabel(b.Status_OS)}</span>
        </div>

        <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center;">
          ${payPillHtml}
        </div>

        <div class="os-info-grid">
          <div>👤 <strong>${escapeHtml(b.Cliente_Nome)}</strong></div>
          <div>🚗 ${escapeHtml(b.Veiculo)} — Placa <strong>${escapeHtml(b.Placa)}</strong></div>
          <div>🧼 ${escapeHtml(b.Servico)}</div>
          ${b.Extras_Adicionais ? `<div>✨ <strong>Extras:</strong> ${escapeHtml(b.Extras_Adicionais)}</div>` : ''}
        </div>

        <div class="os-address">📍 ${escapeHtml(b.Endereco)}</div>

        <div class="os-quick-links">
          <a href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener" class="btn btn-outline btn-sm">🗺️ Abrir Mapa</a>
          ${
            !isCompleted
              ? `<button type="button" class="btn btn-outline btn-sm" data-notify-arrival="${escapeHtml(b.ID_OS)}">🔔 Avisar Chegada</button>`
              : `<button type="button" class="btn btn-outline btn-sm" disabled>✅ Finalizado</button>`
          }
        </div>

        <!-- FOTOS ANTES / DEPOIS -->
        <div class="photos-panel">
          <div class="photos-header">
            <strong>📸 Fotos Obrigatórias (${req} Antes + ${req} Depois)</strong>
            <div class="photo-badges">
              <span class="photo-badge ${beforeOk ? 'ok' : ''}">Antes: ${b.beforePhotosCount}/${req}</span>
              <span class="photo-badge ${afterOk ? 'ok' : ''}">Depois: ${b.afterPhotosCount}/${req}</span>
            </div>
          </div>

          <div class="photo-stage-box">
            <div class="photo-stage-top">
              <span>1. Fotos ANTES da lavagem</span>
              ${
                !isCompleted
                  ? `<button type="button" class="btn btn-outline btn-sm" data-upload-photo="${escapeHtml(b.ID_OS)}" data-stage="before">📷 + Foto Antes</button>`
                  : ''
              }
            </div>
            <div class="photo-thumbs">${renderPhotoStageSlots(b, 'before')}</div>
          </div>

          <div class="photo-stage-box">
            <div class="photo-stage-top">
              <span>2. Fotos DEPOIS da lavagem</span>
              ${
                !isCompleted
                  ? `<button type="button" class="btn btn-outline btn-sm" data-upload-photo="${escapeHtml(b.ID_OS)}" data-stage="after">✨ + Foto Depois</button>`
                  : ''
              }
            </div>
            <div class="photo-thumbs">${renderPhotoStageSlots(b, 'after')}</div>
          </div>
        </div>

        ${fieldExtrasHtml}

        ${
          !isCompleted
            ? `
          <div class="os-ops-actions">
            ${
              b.Status_OS === 'confirmado'
                ? `<button type="button" class="btn btn-sky btn-block" data-os-action="em_deslocamento" data-os="${escapeHtml(b.ID_OS)}">🛵 Avisar Cliente: Estou a Caminho${!isOsPaid && !isPostpaid ? ' (+ Enviar Pix)' : ''}</button>`
                : ''
            }
            ${
              !isOsPaid && !isPostpaid
                ? `<button type="button" class="btn btn-primary btn-block" data-send-os-charge="${escapeHtml(b.ID_OS)}">💳 ${b.chargeSentAt ? 'Reenviar' : 'Enviar'} Cobrança Pix pela Eco Jato</button>`
                : ''
            }
            <button type="button" class="btn btn-outline btn-block" data-open-extra-modal="${escapeHtml(b.ID_OS)}">
              ✨ Vender Serviço Extra &amp; Gerar Pix (Comissão Imediata)
            </button>
            <button type="button" class="btn ${b.readyToComplete ? 'btn-success' : 'btn-outline'} btn-block"
              data-os-action="concluido" data-os="${escapeHtml(b.ID_OS)}"
              ${b.readyToComplete ? '' : 'data-photos-incomplete="1"'}>
              ${completeBtnLabel}${b.readyToComplete && !isOsPaid ? ' (+ Cobrar Pix)' : ''}
            </button>
          </div>
        `
            : !isOsPaid
              ? `
          <div class="os-ops-actions">
            <button type="button" class="btn btn-primary btn-block" data-send-os-charge="${escapeHtml(b.ID_OS)}">
              💳 Reenviar Cobrança Pix Pós-Lavagem pela Eco Jato
            </button>
          </div>
        `
              : ''
        }
      </article>
    `;
  }

  function renderSchedule() {
    $('schedule-today-date').textContent = `Hoje em Belém: ${formatISOToBR(state.todayIso)}`;
    $('today-count-badge').textContent = `${state.schedule.today.length} hoje`;
    $('upcoming-count-badge').textContent = `${state.schedule.upcoming.length}`;

    $('schedule-today-list').innerHTML =
      state.schedule.today.length === 0
        ? `<div class="empty-card">Nenhuma lavagem agendada para hoje ainda.<br/>Assim que entrar um novo agendamento, você será avisado no WhatsApp! 🛵</div>`
        : state.schedule.today.map((b) => renderOsCard(b, false)).join('');

    $('schedule-upcoming-list').innerHTML =
      state.schedule.upcoming.length === 0
        ? `<div class="empty-card">Nenhum agendamento futuro na fila no momento.</div>`
        : state.schedule.upcoming.map((b) => renderOsCard(b, true)).join('');

    $('schedule-recent-list').innerHTML =
      state.schedule.recentPast.length === 0
        ? `<div class="empty-card">Sem atendimentos anteriores registrados.</div>`
        : state.schedule.recentPast.map((b) => renderOsCard(b, true)).join('');
  }

  // ===========================================================================
  // Cycle & Commissions Report
  // ===========================================================================

  async function loadCycleReport() {
    try {
      const q = state.selectedCycle ? `?cycle=${encodeURIComponent(state.selectedCycle)}` : '';
      const res = await api(`/api/washer/cycle${q}`);
      state.cycleReport = res.report;
      if (res.report?.cycle?.cycleKey) {
        state.selectedCycle = res.report.cycle.cycleKey;
        $('cycle-month-input').value = state.selectedCycle;
      }
      renderCycleReport();
    } catch (err) {
      showToast(err.message || 'Erro ao carregar extrato do ciclo.', 'error');
    }
  }

  function renderCycleReport() {
    const r = state.cycleReport;
    if (!r) return;

    $('cycle-period-badge').textContent = `Período ${r.cycle.label} • Fecha no último dia útil (${r.cycle.closingDateBR})`;
    $('cycle-total-commission').textContent = formatBRL(r.totalCommissionToReceive);
    $('cycle-wash-commission').textContent = formatBRL(r.washBaseCommissionTotal);
    $('cycle-extra-commission').textContent = formatBRL(r.fieldExtrasCommissionTotal);

    $('cycle-meta-label').textContent = `${r.confirmedWashesCount}/${r.goalLimit}`;
    $('cycle-meta-bar').style.width = `${r.progressPercent}%`;
    $('cycle-meta-sub').textContent = r.isWithinFixedSalaryGoal
      ? `Faltam ${r.goalLimit - r.confirmedWashesCount} lavagem(ns) para liberar comissão nas lavagens base (${r.completedWashesCount} concluídas)`
      : `Meta batida! 🎉 Comissão integral liberada em todas as lavagens acima de ${r.goalLimit}.`;

    $('cycle-extras-count').textContent = `${r.extraCharges.length}`;
    $('cycle-extras-list').innerHTML =
      r.extraCharges.length === 0
        ? `<div class="sub-text">Nenhum serviço extra gerado neste ciclo ainda.</div>`
        : r.extraCharges
            .map(
              (ex) => `
              <div class="compact-row">
                <div>
                  <strong>${escapeHtml(ex.extras.join(', '))}</strong>
                  <div class="sub-text">${formatISOToBR(ex.dataServico)} • OS ${escapeHtml(ex.osCode)} (${escapeHtml(ex.clienteNome)})</div>
                </div>
                <div class="right-col">
                  <div class="status-chip ${ex.statusPagamento === 'pago' ? 'concluido' : 'aguardando_pagamento'}">
                    ${ex.statusPagamento === 'pago' ? `+${formatBRL(ex.comissaoLavador)}` : '⏳ Pendente'}
                  </div>
                  <div class="sub-text">Pix ${formatBRL(ex.valorTotal)}</div>
                </div>
              </div>
            `
            )
            .join('');

    $('cycle-bookings-count').textContent = `${r.bookings.length}`;
    $('cycle-bookings-list').innerHTML =
      r.bookings.length === 0
        ? `<div class="sub-text">Nenhum serviço registrado neste ciclo ainda.</div>`
        : r.bookings
            .map(
              (b) => `
              <div class="compact-row">
                <div>
                  <strong>${formatISOToBR(b.Data_Servico)} ${escapeHtml(b.Horario)} — ${escapeHtml(b.Cliente_Nome)}</strong>
                  <div class="sub-text">${escapeHtml(b.Veiculo)} (${escapeHtml(b.Placa)}) • ${escapeHtml(b.ID_OS)}</div>
                  <div class="sub-text">📸 Fotos: ${b.beforePhotosCount}/4 antes • ${b.afterPhotosCount}/4 depois</div>
                </div>
                <div class="right-col">
                  <span class="status-chip ${escapeHtml(b.Status_OS)}">${statusBadgeLabel(b.Status_OS)}</span>
                  <div class="sub-text" style="margin-top:4px;">Comissão: <strong>${formatBRL(b.Comissao_Lavador)}</strong></div>
                </div>
              </div>
            `
            )
            .join('');
  }

  // ===========================================================================
  // Extra Pix Modal + Live Polling
  // ===========================================================================

  function stopExtraPolling() {
    if (state.extraPollTimer) {
      clearInterval(state.extraPollTimer);
      state.extraPollTimer = null;
    }
  }

  function findBookingByOs(osCode) {
    return (
      state.schedule.today.find((b) => b.ID_OS === osCode) ||
      state.schedule.upcoming.find((b) => b.ID_OS === osCode) ||
      state.schedule.recentPast.find((b) => b.ID_OS === osCode) ||
      null
    );
  }

  function openExtraModalForOs(osCode) {
    stopExtraPolling();
    const booking = findBookingByOs(osCode);
    if (!booking) return;

    state.activeExtraOs = booking;
    state.activeExtraCharge = null;
    state.activeExtraUrl = '';

    $('extra-modal-os-info').textContent = `OS ${booking.ID_OS} • ${booking.Cliente_Nome} (${booking.Veiculo})`;
    $('extra-modal-error').classList.add('hidden');
    $('extra-select-view').classList.remove('hidden');
    $('extra-pix-result').classList.add('hidden');

    $('extra-catalog-list').innerHTML = state.fieldExtrasCatalog
      .map(
        (ex) => `
        <label class="extra-option-card">
          <input type="checkbox" value="${escapeHtml(ex.id)}" data-price="${ex.price}" data-comm="${ex.commission}" />
          <div class="extra-opt-info">
            <div class="extra-opt-title">${escapeHtml(ex.officialName)}</div>
            <div class="extra-opt-meta">
              <span class="extra-opt-price">Cliente: ${formatBRL(ex.price)}</span>
              <span class="extra-opt-comm">Sua comissão: +${formatBRL(ex.commission)}</span>
            </div>
          </div>
        </label>
      `
      )
      .join('');

    updateExtraTotals();
    $('modal-extra-pix').classList.remove('hidden');
  }

  function updateExtraTotals() {
    const checked = Array.from(
      $('extra-catalog-list').querySelectorAll('input[type="checkbox"]:checked')
    );
    let totalPrice = 0;
    let totalComm = 0;
    $('extra-catalog-list').querySelectorAll('.extra-option-card').forEach((card) => {
      const cb = card.querySelector('input[type="checkbox"]');
      card.classList.toggle('selected', cb.checked);
    });
    checked.forEach((cb) => {
      totalPrice += Number(cb.dataset.price || 0);
      totalComm += Number(cb.dataset.comm || 0);
    });
    $('extra-sum-price').textContent = formatBRL(totalPrice);
    $('extra-sum-commission').textContent = `+${formatBRL(totalComm)}`;
    $('btn-generate-extra-pix').disabled = checked.length === 0;
  }

  function showExtraPixResult(extraCharge, sentWhatsApp = true) {
    state.activeExtraCharge = extraCharge;

    $('extra-select-view').classList.add('hidden');
    $('extra-pix-result').classList.remove('hidden');

    const banner = $('extra-pix-status-banner');
    const isPaid = extraCharge.statusPagamento === 'pago';
    banner.className = `pix-status-banner ${isPaid ? 'paid' : 'pending'}`;
    banner.textContent = isPaid
      ? `✅ Extra pago! Comissão de ${formatBRL(extraCharge.comissaoLavador)} creditada!`
      : '⏳ Aguardando pagamento Pix do cliente...';

    const sentNotice = $('extra-sent-notice');
    sentNotice.classList.toggle('hidden', isPaid);
    if (!isPaid) {
      sentNotice.innerHTML = sentWhatsApp
        ? '✅ Link de pagamento + chave Pix oficial enviados pelo <strong>WhatsApp da Eco Jato</strong> direto para o cliente! Ele também pode escanear o QR Code abaixo:'
        : '📲 Mostre o QR Code abaixo para o cliente escanear ou toque em <strong>Reenviar pelo WhatsApp da Eco Jato</strong>.';
    }

    const qrImg = $('extra-qr-img');
    if (extraCharge.qrCodeBase64) {
      qrImg.src = extraCharge.qrCodeBase64.startsWith('data:')
        ? extraCharge.qrCodeBase64
        : `data:image/png;base64,${extraCharge.qrCodeBase64}`;
      qrImg.classList.remove('hidden');
    } else {
      qrImg.classList.add('hidden');
    }

    $('extra-result-details').innerHTML = `
      <strong>${escapeHtml(extraCharge.extras.join(' + '))}</strong><br/>
      Total Pix: <strong>${formatBRL(extraCharge.valorTotal)}</strong> • Sua comissão: <strong style="color:#059669;">${formatBRL(extraCharge.comissaoLavador)}</strong>
    `;

    $('btn-resend-extra-wa').classList.toggle('hidden', isPaid);
    $('btn-demo-pay-extra').classList.toggle('hidden', !state.demoMode || isPaid);

    stopExtraPolling();
    if (!isPaid) {
      state.extraPollTimer = setInterval(async () => {
        if (document.hidden) return;
        try {
          const check = await api(`/api/washer/extras/${encodeURIComponent(extraCharge.id)}`);
          const st = String(check.extraCharge?.statusPagamento || '').toLowerCase();
          if (st === 'pago') {
            stopExtraPolling();
            showExtraPixResult(check.extraCharge, true);
            showToast(`💰 Extra pago! +${formatBRL(check.extraCharge.comissaoLavador)} na sua comissão!`);
            await Promise.all([loadSchedule(), loadCycleReport()]);
          } else if (st === 'cancelado' || st === 'expirado') {
            stopExtraPolling();
          }
        } catch {
          // ignore transient poll error
        }
      }, 4000);
    }
  }

  async function openExistingExtra(extraId, osCode) {
    const booking = findBookingByOs(osCode);
    if (booking) {
      $('extra-modal-os-info').textContent = `OS ${booking.ID_OS} • ${booking.Cliente_Nome} (${booking.Veiculo})`;
    }
    try {
      const res = await api(`/api/washer/extras/${encodeURIComponent(extraId)}`);
      $('modal-extra-pix').classList.remove('hidden');
      showExtraPixResult(res.extraCharge, true);
    } catch (err) {
      showToast(err.message || 'Erro ao abrir cobrança extra.', 'error');
    }
  }

  function closeExtraModal() {
    stopExtraPolling();
    $('modal-extra-pix').classList.add('hidden');
  }

  // ===========================================================================
  // Event Bindings
  // ===========================================================================

  function bindEvents() {
    // Request OTP
    $('washer-otp-request-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('washer-login-error').classList.add('hidden');
      const phone = $('login-phone').value.trim();
      const btn = $('btn-request-otp');
      btn.disabled = true;
      btn.textContent = 'Enviando código...';
      try {
        const res = await api('/api/washer/auth/request-code', {
          method: 'POST',
          body: JSON.stringify({ phone }),
        });
        state.pendingOtpPhone = phone;
        $('otp-washer-name').textContent = res.maskedName || res.idMoto;
        if (res.demoCode) {
          $('otp-demo-hint').textContent = `Modo Demo — código: ${res.demoCode}`;
          $('otp-demo-hint').classList.remove('hidden');
        } else {
          $('otp-demo-hint').classList.add('hidden');
        }
        $('washer-otp-request-form').classList.add('hidden');
        $('washer-otp-verify-form').classList.remove('hidden');
        $('login-otp').value = '';
        $('login-otp').focus();
      } catch (err) {
        $('washer-login-error').textContent = err.message || 'Não foi possível enviar o código.';
        $('washer-login-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = '📲 Receber Código no WhatsApp';
      }
    });

    // Verify OTP
    $('washer-otp-verify-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('washer-login-error').classList.add('hidden');
      const code = $('login-otp').value.trim();
      const btn = $('btn-verify-otp');
      btn.disabled = true;
      try {
        const res = await api('/api/washer/auth/verify-code', {
          method: 'POST',
          body: JSON.stringify({ phone: state.pendingOtpPhone, code }),
        });
        state.token = res.token;
        localStorage.setItem(TOKEN_KEY, res.token);
        await bootAuthenticated();
        showToast(`Bem-vindo, ${res.washer?.Nome || 'lavador'}!`);
      } catch (err) {
        $('washer-login-error').textContent = err.message || 'Código inválido.';
        $('washer-login-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-change-phone').addEventListener('click', () => {
      $('washer-otp-verify-form').classList.add('hidden');
      $('washer-otp-request-form').classList.remove('hidden');
      $('washer-login-error').classList.add('hidden');
    });

    // Topbar & Bottom Nav
    $('btn-refresh-washer').addEventListener('click', async () => {
      await Promise.all([loadSchedule(), loadCycleReport()]);
      showToast('Agenda e ciclo atualizados!');
    });
    $('btn-logout-washer').addEventListener('click', () => logout(true));

    document.querySelectorAll('.bnav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.washerTab));
    });

    $('cycle-month-input').addEventListener('change', (e) => {
      state.selectedCycle = e.target.value;
      loadCycleReport();
    });

    // Delegated clicks inside Schedule tab (photos, status actions, extras)
    $('view-schedule').addEventListener('click', async (e) => {
      const zoomImg = e.target.closest('[data-zoom-photo]');
      if (zoomImg) {
        $('lightbox-img').src = zoomImg.dataset.zoomPhoto;
        $('lightbox-caption').textContent = zoomImg.dataset.zoomCaption || 'Foto da OS';
        $('modal-photo-preview').classList.remove('hidden');
        return;
      }

      const delBtn = e.target.closest('[data-del-photo]');
      if (delBtn) {
        const osCode = delBtn.dataset.os;
        const photoId = delBtn.dataset.delPhoto;
        if (!confirm('Remover esta foto?')) return;
        try {
          await api(`/api/washer/os/${encodeURIComponent(osCode)}/photos/${encodeURIComponent(photoId)}`, {
            method: 'DELETE',
          });
          showToast('Foto removida.');
          await loadSchedule();
        } catch (err) {
          showToast(err.message || 'Erro ao remover foto.', 'error');
        }
        return;
      }

      const uploadBtn = e.target.closest('[data-upload-photo]');
      if (uploadBtn) {
        state.pendingPhotoTarget = {
          osCode: uploadBtn.dataset.uploadPhoto,
          stage: uploadBtn.dataset.stage,
        };
        const fileInput = $('photo-file-input');
        fileInput.value = '';
        fileInput.click();
        return;
      }

      const extraModalBtn = e.target.closest('[data-open-extra-modal]');
      if (extraModalBtn) {
        openExtraModalForOs(extraModalBtn.dataset.openExtraModal);
        return;
      }

      const existingExtraBtn = e.target.closest('[data-open-existing-extra]');
      if (existingExtraBtn) {
        openExistingExtra(existingExtraBtn.dataset.openExistingExtra, existingExtraBtn.dataset.os);
        return;
      }

      const chargeBtn = e.target.closest('[data-send-os-charge]');
      if (chargeBtn) {
        const osCode = chargeBtn.dataset.sendOsCharge;
        chargeBtn.disabled = true;
        try {
          const res = await api(`/api/washer/os/${encodeURIComponent(osCode)}/send-charge`, {
            method: 'POST',
          });
          if (res.alreadyPaid) {
            showToast('✅ Esta OS já foi paga pelo cliente!');
          } else if (res.sentWhatsApp) {
            showToast('💳 Cobrança Pix oficial enviada pelo WhatsApp da Eco Jato!');
          } else {
            showToast(
              '⚠️ Pix gerado, mas houve falha no envio pelo WhatsApp. Tente reenviar ou avise a central.',
              'error'
            );
          }
          await loadSchedule();
        } catch (err) {
          showToast(err.message || 'Erro ao enviar cobrança pela Eco Jato.', 'error');
        } finally {
          chargeBtn.disabled = false;
        }
        return;
      }

      const arrivalBtn = e.target.closest('[data-notify-arrival]');
      if (arrivalBtn) {
        const osCode = arrivalBtn.dataset.notifyArrival;
        arrivalBtn.disabled = true;
        try {
          const res = await api(`/api/washer/os/${encodeURIComponent(osCode)}/notify-arrival`, {
            method: 'POST',
          });
          showToast(
            res.chargeSent
              ? '🔔 Chegada avisada + Cobrança Pix oficial enviada pelo WhatsApp da Eco Jato!'
              : '🔔 Cliente avisado pelo WhatsApp oficial da Eco Jato que você chegou!'
          );
          await loadSchedule();
        } catch (err) {
          showToast(err.message || 'Não foi possível avisar chegada agora.', 'error');
        } finally {
          arrivalBtn.disabled = false;
        }
        return;
      }

      const statusBtn = e.target.closest('[data-os-action]');
      if (statusBtn) {
        const osCode = statusBtn.dataset.os;
        const status = statusBtn.dataset.osAction;
        if (status === 'concluido' && statusBtn.dataset.photosIncomplete === '1') {
          showToast('Envie 4 fotos ANTES e 4 fotos DEPOIS para liberar a conclusão!', 'error');
          return;
        }
        if (
          status === 'concluido' &&
          !confirm(`Confirmar conclusão da OS ${osCode} e avisar o cliente no WhatsApp?`)
        ) {
          return;
        }
        statusBtn.disabled = true;
        try {
          const res = await api(`/api/washer/os/${encodeURIComponent(osCode)}/status`, {
            method: 'POST',
            body: JSON.stringify({ status }),
          });
          showToast(
            status === 'em_deslocamento'
              ? res.chargeSent
                ? '🛵 Cliente avisado + Cobrança Pix enviada pelo WhatsApp da Eco Jato!'
                : '🛵 Cliente avisado que você está a caminho!'
              : res.chargeSent
                ? '✅ Lavagem concluída + Pix pós-pago enviado pelo WhatsApp da Eco Jato!'
                : '✅ Lavagem concluída e cliente notificado!'
          );
          await Promise.all([loadSchedule(), loadCycleReport()]);
        } catch (err) {
          showToast(err.message || 'Erro ao atualizar status.', 'error');
        } finally {
          statusBtn.disabled = false;
        }
      }
    });

    // File input handler -> compress & upload (suporta seleção múltipla de até 4 fotos de uma vez!)
    $('photo-file-input').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []).slice(0, 8);
      const target = state.pendingPhotoTarget ? { ...state.pendingPhotoTarget } : null;
      state.pendingPhotoTarget = null;
      e.target.value = '';
      if (files.length === 0 || !target) return;

      const label = target.stage === 'before' ? 'ANTES' : 'DEPOIS';
      let uploaded = 0;
      let lastSummary = null;

      try {
        for (let i = 0; i < files.length; i += 1) {
          showToast(
            files.length > 1
              ? `📤 Enviando foto ${i + 1} de ${files.length} (${label})...`
              : `📤 Enviando foto (${label})...`
          );
          const imageDataUrl = await compressImageFile(files[i]);
          const res = await api(`/api/washer/os/${encodeURIComponent(target.osCode)}/photos`, {
            method: 'POST',
            body: JSON.stringify({ stage: target.stage, imageDataUrl }),
          });
          uploaded += 1;
          lastSummary = res.summary;
        }
        if (lastSummary) {
          showToast(
            `📸 ${uploaded} foto(s) ${label} salva(s)! (${lastSummary.beforeCount}/4 antes • ${lastSummary.afterCount}/4 depois)`
          );
        }
        await loadSchedule();
      } catch (err) {
        showToast(err.message || 'Não foi possível enviar a foto.', 'error');
        if (uploaded > 0) await loadSchedule();
      }
    });

    // Extra modal controls
    $('btn-close-extra-modal').addEventListener('click', closeExtraModal);
    $('modal-extra-pix').addEventListener('click', (e) => {
      if (e.target === $('modal-extra-pix')) closeExtraModal();
    });
    $('extra-catalog-list').addEventListener('change', updateExtraTotals);

    $('btn-generate-extra-pix').addEventListener('click', async () => {
      if (!state.activeExtraOs) return;
      $('extra-modal-error').classList.add('hidden');
      const selectedIds = Array.from(
        $('extra-catalog-list').querySelectorAll('input[type="checkbox"]:checked')
      ).map((cb) => cb.value);
      if (selectedIds.length === 0) return;

      const btn = $('btn-generate-extra-pix');
      btn.disabled = true;
      btn.textContent = '⏳ Gerando e enviando pela Eco Jato...';
      try {
        const res = await api(
          `/api/washer/os/${encodeURIComponent(state.activeExtraOs.ID_OS)}/extras`,
          {
            method: 'POST',
            body: JSON.stringify({
              extras: selectedIds,
            }),
          }
        );
        showExtraPixResult(res.extraCharge, Boolean(res.sentWhatsApp));
        showToast(
          res.sentWhatsApp
            ? '📲 Pix oficial enviado do WhatsApp da Eco Jato para o cliente!'
            : 'Pix gerado! Mostre o QR Code ou toque em Reenviar pela Eco Jato.'
        );
        await Promise.all([loadSchedule(), loadCycleReport()]);
      } catch (err) {
        $('extra-modal-error').textContent = err.message || 'Erro ao gerar Pix.';
        $('extra-modal-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = '⚡ Gerar Pix e Enviar pela Eco Jato';
      }
    });

    $('btn-resend-extra-wa').addEventListener('click', async () => {
      if (!state.activeExtraCharge?.id) return;
      const btn = $('btn-resend-extra-wa');
      btn.disabled = true;
      try {
        await api(`/api/washer/extras/${encodeURIComponent(state.activeExtraCharge.id)}/send-whatsapp`, {
          method: 'POST',
        });
        showToast('📲 Link + Pix reenviados pelo WhatsApp oficial da Eco Jato!');
      } catch (err) {
        showToast(err.message || 'Falha ao reenviar pelo WhatsApp da Eco Jato.', 'error');
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-demo-pay-extra').addEventListener('click', async () => {
      if (!state.activeExtraCharge?.id) return;
      try {
        const res = await api(
          `/api/demo/confirm-extra-pix/${encodeURIComponent(state.activeExtraCharge.id)}`,
          { method: 'POST' }
        );
        showExtraPixResult(res.extraCharge, true);
        showToast(`💰 Extra pago! +${formatBRL(res.extraCharge.comissaoLavador)} creditados!`);
        await Promise.all([loadSchedule(), loadCycleReport()]);
      } catch (err) {
        showToast(err.message || 'Erro ao simular pagamento.', 'error');
      }
    });

    // Photo lightbox close
    $('btn-close-lightbox').addEventListener('click', () => {
      $('modal-photo-preview').classList.add('hidden');
    });
    $('modal-photo-preview').addEventListener('click', (e) => {
      if (e.target === $('modal-photo-preview')) {
        $('modal-photo-preview').classList.add('hidden');
      }
    });
  }

  // Init
  bindEvents();
  (async () => {
    const loggedByMagic = await tryMagicLoginFromUrl();
    if (!loggedByMagic) {
      if (state.token) {
        await bootAuthenticated();
      } else {
        showLogin();
      }
    }
  })();
})();
