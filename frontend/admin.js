(() => {
  const TOKEN_KEY = 'ecojato_admin_token';
  const API_BASE = String(window.__ECOJATO_BASE__ || '').replace(/\/+$/, '');

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    activeTab: 'overview',
    month: '',
    todayIso: '',
    dashboard: null,
    bookings: [],
    blocks: [],
    selectedBlockDate: '',
    blockDayGrid: null,
    coupons: [],
    washers: [],
    logs: null,
    editingCouponCode: null,
  };

  const TAB_META = {
    overview: {
      title: 'Visão Geral',
      subtitle: 'Faturamento, Meta 50, conversão e resumo operacional',
    },
    bookings: {
      title: 'Agendamentos (OS)',
      subtitle: 'Gerencie pagamentos Pix, deslocamento, conclusão e reagendamentos',
    },
    blocks: {
      title: 'Bloqueios de Dias e Horários',
      subtitle: 'Feche datas inteiras, períodos ou horários específicos com 1 clique',
    },
    coupons: {
      title: 'Cupons Promocionais',
      subtitle: 'Crie campanhas de desconto e acompanhe o retorno por cupom',
    },
    washers: {
      title: 'Lavadores & Unidades Móveis',
      subtitle: 'Cadastro de equipe, capacidade simultânea e progresso na Meta 50',
    },
    customers: {
      title: 'Clientes (CRM)',
      subtitle: 'Histórico automático de clientes, LTV e alertas de reativação',
    },
    logs: {
      title: 'Operação & Logs',
      subtitle: 'Diagnóstico de integrações, disparos de WhatsApp/E-mail e Google Agenda',
    },
  };

  const INACTIVE_STATUSES = new Set(['cancelado', 'expirado', 'reembolsado', 'estornado']);

  const STATUS_LABELS = {
    aguardando_pagamento: '⏳ Aguardando Pix',
    confirmado: '✅ Confirmado',
    em_deslocamento: '🛵 A Caminho',
    concluido: '🏁 Concluído',
    cancelado: '❌ Cancelado',
    expirado: '⌛ Expirado',
  };

  const PAYMENT_STATUS_LABELS = {
    pago: '✅ Pix pago',
    approved: '✅ Pix pago',
    pendente_no_local: '💳 Pix antes do serviço',
    pos_pago_pendente: '✨ Pós-pago (1ª lavagem)',
    aguardando_pagamento: '⏳ Aguardando Pix',
    expirado: '⌛ Pix expirado',
    cancelado: '❌ Cancelado',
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

  function formatDateTimeBR(raw) {
    if (!raw) return '';
    const str = String(raw).trim();
    const dt = new Date(str);
    if (!Number.isNaN(dt.getTime())) {
      try {
        return dt.toLocaleString('pt-BR', {
          timeZone: 'America/Belem',
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });
      } catch {
        return dt.toLocaleString('pt-BR');
      }
    }
    return str;
  }

  function addDaysISO(iso, days) {
    const dt = new Date(`${iso}T12:00:00Z`);
    dt.setUTCDate(dt.getUTCDate() + days);
    return dt.toISOString().slice(0, 10);
  }

  function showToast(message, type = 'success') {
    const container = $('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type === 'error' ? 'error' : ''}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3600);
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
    const res = await fetch(url, {
      ...options,
      headers,
    });

    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && !path.startsWith('/api/admin/login')) {
      logout(false);
      throw new Error(data.error || 'Sessão expirada. Faça login novamente.');
    }
    if (!res.ok) {
      throw new Error(data.error || `Erro HTTP ${res.status}`);
    }
    return data;
  }

  // ===========================================================================
  // Auth & Boot
  // ===========================================================================

  function renderAdminUser(user) {
    const pill = $('admin-user-pill');
    if (!user || (!user.email && !user.name)) {
      pill.classList.add('hidden');
      return;
    }
    $('admin-user-name').textContent = user.name || 'Gestor';
    $('admin-user-email').textContent = user.email || (user.authMethod === 'password' ? 'Login por senha' : '');
    const avatar = $('admin-user-avatar');
    if (user.picture) {
      avatar.src = user.picture;
      avatar.classList.remove('hidden');
    } else {
      avatar.classList.add('hidden');
    }
    pill.classList.remove('hidden');
  }

  function loadGoogleIdentityScript(clientId) {
    const initBtn = () => {
      if (!window.google?.accounts?.id) return;
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: handleGoogleCredentialResponse,
        auto_select: false,
        cancel_on_tap_outside: true,
      });
      const container = $('google-signin-btn');
      container.innerHTML = '';
      window.google.accounts.id.renderButton(container, {
        theme: 'outline',
        size: 'large',
        type: 'standard',
        shape: 'rectangular',
        text: 'signin_with',
        logo_alignment: 'left',
        width: 340,
        locale: 'pt-BR',
      });
    };

    if (window.google?.accounts?.id) {
      initBtn();
      return;
    }

    if (document.getElementById('google-gsi-script')) return;
    const script = document.createElement('script');
    script.id = 'google-gsi-script';
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = initBtn;
    document.head.appendChild(script);
  }

  async function handleGoogleCredentialResponse(response) {
    $('login-error').classList.add('hidden');
    if (!response?.credential) {
      $('login-error').textContent = 'Não foi possível obter a credencial do Google.';
      $('login-error').classList.remove('hidden');
      return;
    }

    try {
      const data = await api('/api/admin/login/google', {
        method: 'POST',
        body: JSON.stringify({ credential: response.credential }),
      });
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      renderAdminUser(data.user);
      showAppShell();
      await loadAllData();
      showToast(`Bem-vindo, ${data.user?.name || 'Gestor'}!`);
    } catch (err) {
      $('login-error').textContent = err.message || 'Falha no login com Google.';
      $('login-error').classList.remove('hidden');
    }
  }

  async function checkAuthInfo() {
    try {
      const info = await fetch(`${API_BASE}/api/admin/auth/info`).then((r) => r.json());
      const googleEnabled = Boolean(info.googleEnabled && info.googleClientId);
      const passwordEnabled = info.passwordEnabled !== false;

      if (googleEnabled) {
        $('google-signin-section').classList.remove('hidden');
        loadGoogleIdentityScript(info.googleClientId);
      }

      if (googleEnabled && passwordEnabled) {
        $('login-divider').classList.remove('hidden');
      }

      if (!passwordEnabled) {
        $('login-form').classList.add('hidden');
      } else {
        $('login-form').classList.remove('hidden');
      }

      if (info.defaultPasswordHint && passwordEnabled) {
        $('demo-password-text').textContent = info.defaultPasswordHint;
        $('demo-login-hint').classList.remove('hidden');
        $('fill-demo-pass-btn').onclick = () => {
          $('admin-password').value = info.defaultPasswordHint;
          $('admin-password').focus();
        };
      }
    } catch {
      // ignore
    }
  }

  function showLoginScreen() {
    $('app-shell').classList.add('hidden');
    $('login-screen').classList.remove('hidden');
    if (!$('login-form').classList.contains('hidden')) {
      $('admin-password').focus();
    }
  }

  function showAppShell() {
    $('login-screen').classList.add('hidden');
    $('app-shell').classList.remove('hidden');
  }

  function logout(notify = true) {
    state.token = '';
    localStorage.removeItem(TOKEN_KEY);
    renderAdminUser(null);
    if (window.google?.accounts?.id) {
      window.google.accounts.id.disableAutoSelect();
    }
    showLoginScreen();
    if (notify) showToast('Você saiu do painel.');
  }

  async function bootAuthenticated() {
    try {
      const session = await api('/api/admin/session');
      renderAdminUser(session.user);
      showAppShell();
      await loadAllData();
    } catch {
      showLoginScreen();
    }
  }

  // ===========================================================================
  // Navigation & Modals
  // ===========================================================================

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${tab}`);
    });

    const meta = TAB_META[tab] || TAB_META.overview;
    $('page-title').textContent = meta.title;
    $('page-subtitle').textContent = meta.subtitle;

    closeSidebar();

    if (tab === 'logs') loadLogs();
    if (tab === 'blocks') loadBlockDayGrid(state.selectedBlockDate || state.todayIso);
  }

  function openSidebar() {
    $('sidebar').classList.add('open');
    $('sidebar-backdrop').classList.remove('hidden');
  }

  function closeSidebar() {
    $('sidebar').classList.remove('open');
    $('sidebar-backdrop').classList.add('hidden');
  }

  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  // ===========================================================================
  // Data Loading
  // ===========================================================================

  async function loadAllData() {
    try {
      const monthQuery = state.month ? `?month=${encodeURIComponent(state.month)}` : '';
      const [dashData, bookingsData, blocksData, washersData] = await Promise.all([
        api(`/api/admin/dashboard${monthQuery}`),
        api('/api/admin/bookings'),
        api('/api/admin/blocks'),
        api(`/api/admin/washers${monthQuery}`),
      ]);

      state.dashboard = dashData;
      state.todayIso = dashData.analytics.todayIso;
      if (!state.month) {
        state.month = dashData.analytics.monthKey;
        $('global-month-input').value = state.month;
      }
      if (!state.selectedBlockDate) {
        state.selectedBlockDate = state.todayIso;
        $('block-date-picker').value = state.todayIso;
      }

      state.bookings = bookingsData.bookings || [];
      state.blocks = blocksData.blocks || [];
      state.coupons = dashData.analytics.couponStats || [];
      state.washers = washersData.washers || [];

      updateTopbarMeta();
      populateStaticSelects();
      renderOverview();
      renderBookingsTable();
      renderBlocksList();
      renderCouponsList();
      renderWashersGrid();
      renderCustomersTable();

      await loadBlockDayGrid(state.selectedBlockDate);
      if (state.activeTab === 'logs') {
        await loadLogs();
      }
    } catch (err) {
      showToast(err.message || 'Erro ao carregar dados do painel.', 'error');
    }
  }

  function updateTopbarMeta() {
    const integ = state.dashboard?.integrations;
    if (!integ) return;
    const pill = $('mode-pill');
    if (integ.demoMode) {
      pill.textContent = 'Modo Demo • Local';
      pill.classList.remove('prod');
    } else {
      pill.textContent = 'Produção • Google Sheets';
      pill.classList.add('prod');
    }

    const pendingCount = state.bookings.filter(
      (b) => b.Status_OS === 'aguardando_pagamento' || b.Status_OS === 'confirmado' || b.Status_OS === 'em_deslocamento'
    ).length;
    const bBadge = $('nav-badge-bookings');
    bBadge.textContent = String(pendingCount);
    bBadge.classList.toggle('hidden', pendingCount === 0);

    const futureBlocks = state.dashboard.analytics.kpis.bloqueiosFuturos;
    const blBadge = $('nav-badge-blocks');
    blBadge.textContent = String(futureBlocks);
    blBadge.classList.toggle('hidden', futureBlocks === 0);
  }

  function populateStaticSelects() {
    const catalog = state.dashboard?.catalog;
    if (!catalog) return;

    // Booking filter washer select
    const currentWasherFilter = $('filter-washer').value || 'TODOS';
    $('filter-washer').innerHTML =
      `<option value="TODOS">Todos os lavadores</option>` +
      state.washers
        .map(
          (w) =>
            `<option value="${escapeHtml(w.ID_Moto)}">${escapeHtml(w.ID_Moto)} — ${escapeHtml(
              `${w.Nome} ${w.Sobrenome}`.trim()
            )}</option>`
        )
        .join('');
    $('filter-washer').value = currentWasherFilter;

    // Manual booking modal selects
    $('mb-service-select').innerHTML = catalog.baseServices
      .map(
        (s) =>
          `<option value="${escapeHtml(s.officialName)}">${escapeHtml(s.officialName)} (${formatBRL(s.price)})</option>`
      )
      .join('');

    $('mb-washer-select').innerHTML =
      `<option value="">Automático (próximo disponível)</option>` +
      state.washers
        .filter((w) => w.Status === 'ativo')
        .map(
          (w) =>
            `<option value="${escapeHtml(w.ID_Moto)}">${escapeHtml(w.ID_Moto)} — ${escapeHtml(
              `${w.Nome} ${w.Sobrenome}`.trim()
            )}</option>`
        )
        .join('');

    $('mb-extras-list').innerHTML = catalog.extraServices
      .map(
        (e) => `
        <label class="check-box-row">
          <input type="checkbox" name="extras" value="${escapeHtml(e.officialName)}" />
          <span>${escapeHtml(e.officialName)} <strong>(+${formatBRL(e.price)})</strong></span>
        </label>`
      )
      .join('');

    // Edit booking modal selects
    $('eb-slot').innerHTML = catalog.slots
      .map((slot) => `<option value="${slot}">${slot}</option>`)
      .join('');

    $('eb-washer').innerHTML = state.washers
      .map(
        (w) =>
          `<option value="${escapeHtml(w.ID_Moto)}">${escapeHtml(w.ID_Moto)} — ${escapeHtml(
            `${w.Nome} ${w.Sobrenome}`.trim()
          )} (${w.Status})</option>`
      )
      .join('');
  }

  // ===========================================================================
  // TAB 1: Overview Render
  // ===========================================================================

  function renderOverview() {
    const analytics = state.dashboard?.analytics;
    if (!analytics) return;
    const { kpis, dailySeries, washerProgress, serviceBreakdown, extraBreakdown } = analytics;

    // Operational payment settings toggles
    const settings = state.dashboard?.settings;
    if (settings) {
      $('setting-allow-deferred').checked = Boolean(settings.allowBookingWithoutPrepayment);
      $('setting-allow-postpaid-new').checked = Boolean(settings.allowPostpaidForNewCustomers);
      $('setting-auto-charge-enroute').checked = Boolean(settings.autoChargeOnEnRoute);
    }

    // Stale pending banner
    const staleBanner = $('stale-alert-banner');
    if (kpis.pendentesExpiradosCount > 0) {
      $('stale-alert-text').textContent = `${kpis.pendentesExpiradosCount} agendamento(s) aguardando Pix há mais de 30 minutos estão travando vagas na agenda.`;
      staleBanner.classList.remove('hidden');
    } else {
      staleBanner.classList.add('hidden');
    }

    const cycleSub = analytics.cycleRange
      ? `Ciclo ${analytics.cycleRange.label} (fecha ${analytics.cycleRange.closingDateBR})`
      : analytics.monthKey;

    // KPI Cards
    $('kpi-grid').innerHTML = `
      <div class="kpi-card accent">
        <div class="kpi-label"><span>Faturamento Confirmado (${analytics.monthKey})</span><span>💰</span></div>
        <div class="kpi-value">${formatBRL(kpis.faturamentoConfirmadoMes)}</div>
        <div class="kpi-sub">Hoje: ${formatBRL(kpis.faturamentoHoje)} • ${escapeHtml(cycleSub)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>Lavagens no Ciclo</span><span>🚗</span></div>
        <div class="kpi-value">${kpis.confirmadosMes}</div>
        <div class="kpi-sub">${kpis.concluidosMes} concluídas • ${kpis.emDeslocamentoMes} a caminho • ${kpis.agendamentosHoje} hoje</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>Pix Pendente</span><span>⏳</span></div>
        <div class="kpi-value">${formatBRL(kpis.receitaPendentePix)}</div>
        <div class="kpi-sub">${kpis.pendentesMes} pedido(s) aguardando • Conversão: ${kpis.taxaConversao}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label"><span>Comissões no Ciclo</span><span>🛵</span></div>
        <div class="kpi-value">${formatBRL(kpis.totalComissoesMes)}</div>
        <div class="kpi-sub">Lavagens: ${formatBRL(kpis.totalComissoesLavagensMes || 0)} • Extras Campo: ${formatBRL(kpis.totalFieldExtrasCommissionMes || 0)}</div>
      </div>
    `;

    // Daily Bar Chart
    const maxRev = Math.max(
      1,
      ...dailySeries.map((d) => (d.revenue > 0 ? d.revenue : d.pendingCount * 70))
    );
    $('daily-chart').innerHTML = dailySeries
      .map((d) => {
        const isToday = d.date === analytics.todayIso;
        const heightPct =
          d.revenue > 0
            ? Math.max(12, Math.round((d.revenue / maxRev) * 100))
            : d.pendingCount > 0
              ? 18
              : 0;
        const fillClass =
          d.revenue > 0 ? '' : d.pendingCount > 0 ? 'pending-only' : 'empty';
        const topLabel =
          d.confirmedCount > 0
            ? `${d.confirmedCount}`
            : d.pendingCount > 0
              ? `${d.pendingCount}?`
              : '';
        const title = `${formatISOToBR(d.date)}: ${d.confirmedCount} confirmada(s) (${formatBRL(
          d.revenue
        )}), ${d.pendingCount} pendente(s)`;

        return `
          <div class="bar-col ${isToday ? 'is-today' : ''}" title="${escapeHtml(title)}">
            <div class="bar-track">
              <div class="bar-val">${topLabel}</div>
              <div class="bar-fill ${fillClass}" style="height: ${heightPct}%"></div>
            </div>
            <div class="bar-label">${escapeHtml(d.label)}</div>
          </div>
        `;
      })
      .join('');

    // Washer Meta 50 progress
    $('overview-washer-progress').innerHTML =
      washerProgress.length === 0
        ? `<div class="empty-state">Nenhum lavador cadastrado.</div>`
        : washerProgress
            .map(
              (w) => `
            <div class="progress-item">
              <div class="progress-top">
                <div>
                  <strong>${escapeHtml(w.NomeCompleto)}</strong>
                  <span class="cell-sub"> • ${escapeHtml(w.ID_Moto)} (${escapeHtml(w.Moto_Modelo)})</span>
                </div>
                <span class="status-badge st-${escapeHtml(w.Status)}">${escapeHtml(w.Status)}</span>
              </div>
              <div class="progress-bar-bg">
                <div class="progress-bar-fill ${w.isWithinFixedSalaryGoal ? '' : 'unlocked'}" style="width: ${w.progressPercent}%"></div>
              </div>
              <div class="progress-meta">
                <span>${escapeHtml(w.statusLabel)}</span>
                <strong>Receita: ${formatBRL(w.totalRevenue)}</strong>
              </div>
            </div>
          `
            )
            .join('');

    // Service Breakdown
    $('overview-services-breakdown').innerHTML =
      serviceBreakdown.length === 0
        ? `<div class="empty-state">Ainda sem lavagens confirmadas neste mês.</div>`
        : serviceBreakdown
            .map(
              (s) => `
            <div class="breakdown-row">
              <span>${escapeHtml(s.servico)}</span>
              <strong>${s.count}x • ${formatBRL(s.revenue)}</strong>
            </div>
          `
            )
            .join('');

    // Extras Breakdown
    $('overview-extras-breakdown').innerHTML =
      extraBreakdown.length === 0
        ? `<div class="empty-state">Nenhum serviço adicional vendido neste mês.</div>`
        : extraBreakdown
            .map(
              (e) => `
            <div class="breakdown-row">
              <span>✨ ${escapeHtml(e.extra)}</span>
              <strong>${e.count}x (${e.attachRatePercent}% das lavagens)</strong>
            </div>
          `
            )
            .join('');

    // Today's Agenda
    $('today-agenda-subtitle').textContent = `Data em Belém: ${formatISOToBR(analytics.todayIso)}`;
    const todayItems = state.bookings
      .filter(
        (b) =>
          b.Data_Servico === analytics.todayIso &&
          !INACTIVE_STATUSES.has(String(b.Status_OS || '').toLowerCase()) &&
          !INACTIVE_STATUSES.has(String(b.Status_Pagamento || '').toLowerCase())
      )
      .sort((a, b) => a.Horario.localeCompare(b.Horario));

    $('overview-today-list').innerHTML =
      todayItems.length === 0
        ? `<div class="empty-state">Nenhum agendamento ativo para hoje (${formatISOToBR(analytics.todayIso)}).</div>`
        : todayItems
            .map(
              (b) => `
            <div class="block-item">
              <div>
                <strong>${escapeHtml(b.Horario)} — ${escapeHtml(b.Cliente_Nome)}</strong>
                <div class="cell-sub">${escapeHtml(b.Veiculo)} (${escapeHtml(b.Placa)}) • ${escapeHtml(b.Unidade_Moto)}</div>
                <div class="cell-sub">📍 ${escapeHtml(b.Endereco)}</div>
              </div>
              <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px;">
                <span class="status-badge st-${escapeHtml(b.Status_OS)}">${STATUS_LABELS[b.Status_OS] || escapeHtml(b.Status_OS)}</span>
                <strong>${formatBRL(b.Valor_Total)}</strong>
              </div>
            </div>
          `
            )
            .join('');
  }

  // ===========================================================================
  // TAB 2: Bookings Table & Actions
  // ===========================================================================

  function getFilteredBookings() {
    const search = $('filter-search').value.trim().toLowerCase();
    const status = $('filter-status').value;
    const payment = $('filter-payment')?.value || 'todos';
    const washer = $('filter-washer').value;
    const date = $('filter-date').value;

    return state.bookings.filter((b) => {
      if (status !== 'todos' && b.Status_OS !== status) return false;
      if (payment !== 'todos') {
        const payLower = String(b.Status_Pagamento || '').toLowerCase();
        const osLower = String(b.Status_OS || '').toLowerCase();
        const isInactive = osLower === 'cancelado' || osLower === 'expirado';
        if (payment === 'pendente_geral') {
          const isUnpaid =
            payLower === 'aguardando_pagamento' ||
            payLower === 'pendente_no_local' ||
            payLower === 'pos_pago_pendente';
          if (!isUnpaid || isInactive) return false;
        } else if (payment === 'pago') {
          if (payLower !== 'pago' && payLower !== 'approved') return false;
        } else if (payLower !== payment) {
          return false;
        }
      }
      if (washer !== 'TODOS' && b.Unidade_Moto !== washer) return false;
      if (date && b.Data_Servico !== date) return false;
      if (search) {
        const hay = [
          b.ID_OS,
          b.Cliente_Nome,
          b.Cliente_Whats,
          b.Endereco,
          b.Veiculo,
          b.Placa,
          b.Servico,
          b.Extras_Adicionais,
          b.Cupom_Aplicado,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });
  }

  function renderBookingsTable() {
    const list = getFilteredBookings();
    $('bookings-count-label').textContent = `${list.length} agendamento(s) exibido(s)`;

    if (list.length === 0) {
      $('bookings-tbody').innerHTML = `
        <tr>
          <td colspan="7"><div class="empty-state">Nenhum agendamento encontrado com os filtros atuais.</div></td>
        </tr>
      `;
      return;
    }

    $('bookings-tbody').innerHTML = list
      .map((b) => {
        const stLabel = STATUS_LABELS[b.Status_OS] || b.Status_OS;
        const waDigits = String(b.Cliente_Whats || '').replace(/\D/g, '');
        const waLink = waDigits ? `https://wa.me/${waDigits}` : '';

        const actionBtns = [];
        const osLower = String(b.Status_OS || '').toLowerCase();
        const payLower = String(b.Status_Pagamento || '').toLowerCase();
        const isPaid = payLower === 'pago' || payLower === 'approved';
        const isInactive = INACTIVE_STATUSES.has(osLower) || INACTIVE_STATUSES.has(payLower);
        if (!isPaid && !isInactive) {
          actionBtns.push(
            `<button class="btn btn-outline btn-xs" data-booking-action="send-charge" data-os="${escapeHtml(b.ID_OS)}" title="Enviar link e Pix oficial pelo WhatsApp da Eco Jato">💳 Enviar Pix</button>`
          );
          actionBtns.push(
            `<button class="btn btn-success btn-xs" data-booking-action="confirm" data-os="${escapeHtml(b.ID_OS)}">⚡ Confirmar Pix</button>`
          );
        }
        if (osLower === 'confirmado' && !isInactive) {
          actionBtns.push(
            `<button class="btn btn-primary btn-xs" data-booking-action="enroute" data-os="${escapeHtml(b.ID_OS)}">🛵 A Caminho</button>`
          );
        }
        if ((osLower === 'confirmado' || osLower === 'em_deslocamento') && !isInactive) {
          actionBtns.push(
            `<button class="btn btn-success btn-xs" data-booking-action="complete" data-os="${escapeHtml(b.ID_OS)}">✅ Concluir</button>`
          );
        }
        actionBtns.push(
          `<button class="btn btn-outline btn-xs" data-booking-action="edit" data-os="${escapeHtml(b.ID_OS)}">✏️ Editar</button>`
        );
        if (!isInactive && osLower !== 'concluido') {
          actionBtns.push(
            `<button class="btn btn-danger btn-xs" data-booking-action="cancel" data-os="${escapeHtml(b.ID_OS)}">Cancelar</button>`
          );
        }
        const pc = b.photosCount || { before: 0, after: 0, requiredPerStage: 4, readyToComplete: false };
        actionBtns.push(
          `<button class="btn ${pc.readyToComplete ? 'btn-success' : 'btn-outline'} btn-xs" data-booking-action="photos" data-os="${escapeHtml(b.ID_OS)}" title="Ver fotos antes e depois">📸 ${pc.before}/${pc.requiredPerStage} • ${pc.after}/${pc.requiredPerStage}</button>`
        );
        if (waLink) {
          actionBtns.push(
            `<a class="btn btn-outline btn-xs" href="${escapeHtml(waLink)}" target="_blank" rel="noopener">💬 WhatsApp</a>`
          );
        }
        if (b.actionLinks?.aCaminhoUrl) {
          actionBtns.push(
            `<button class="btn btn-ghost btn-xs" data-booking-action="copy-links" data-os="${escapeHtml(b.ID_OS)}" title="Copiar links do lavador">🔗 Links</button>`
          );
        }

        return `
          <tr class="${b.isStalePending ? 'stale-row' : ''}">
            <td>
              <div class="cell-main">${escapeHtml(b.ID_OS)}</div>
              <div class="cell-sub">📅 ${formatISOToBR(b.Data_Servico)} • <strong>${escapeHtml(b.Horario)}</strong></div>
              ${b.isStalePending ? `<div class="cell-sub" style="color:#b45309;font-weight:600;">⚠️ Pendente &gt;30min</div>` : ''}
            </td>
            <td>
              <div class="cell-main">${escapeHtml(b.Cliente_Nome)}</div>
              <div class="cell-sub">📱 ${escapeHtml(b.Cliente_Whats)}</div>
              <div class="cell-sub">📍 ${escapeHtml(b.Endereco)}</div>
            </td>
            <td>
              <div class="cell-main">${escapeHtml(b.Veiculo)} (${escapeHtml(b.Placa)})</div>
              <div class="cell-sub">${escapeHtml(b.Servico)}</div>
              ${b.Extras_Adicionais ? `<div class="cell-sub">✨ ${escapeHtml(b.Extras_Adicionais)}</div>` : ''}
              ${b.Cupom_Aplicado ? `<div class="cell-sub">🏷️ Cupom: <strong>${escapeHtml(b.Cupom_Aplicado)}</strong></div>` : ''}
            </td>
            <td>
              <div class="cell-main">${escapeHtml(b.Unidade_Moto)}</div>
              <div class="cell-sub">Comissão: ${formatBRL(b.Comissao_Lavador)}</div>
            </td>
            <td>
              <div class="cell-main">${formatBRL(b.Valor_Total)}</div>
              <div class="cell-sub">${escapeHtml(PAYMENT_STATUS_LABELS[payLower] || b.Status_Pagamento)}</div>
            </td>
            <td>
              <span class="status-badge st-${escapeHtml(b.Status_OS)}">${escapeHtml(stLabel)}</span>
            </td>
            <td>
              <div class="cell-actions">${actionBtns.join('')}</div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  async function handleBookingAction(action, osCode) {
    const booking = state.bookings.find((b) => b.ID_OS === osCode);
    if (!booking) return;

    try {
      if (action === 'send-charge') {
        const res = await api(`/api/admin/bookings/${encodeURIComponent(osCode)}/send-charge`, {
          method: 'POST',
        });
        if (res.alreadyPaid) {
          showToast(`OS ${osCode} já está paga!`);
        } else if (res.sentWhatsApp) {
          showToast(`💳 Cobrança Pix oficial enviada pelo WhatsApp da Eco Jato!`);
        } else {
          showToast(
            `⚠️ Pix gerado para a OS ${osCode}, mas falhou o envio no WhatsApp do cliente. Verifique o número/logs.`,
            'error'
          );
        }
        await loadAllData();
      } else if (action === 'confirm') {
        if (!confirm(`Confirmar pagamento Pix da OS ${osCode} (${booking.Cliente_Nome}) e disparar Agenda + Notificações?`)) return;
        await api(`/api/admin/bookings/${encodeURIComponent(osCode)}/confirm-payment`, { method: 'POST' });
        showToast(`OS ${osCode} confirmada com sucesso!`);
        await loadAllData();
      } else if (action === 'enroute') {
        await api(`/api/admin/bookings/${encodeURIComponent(osCode)}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: 'em_deslocamento' }),
        });
        showToast(`Status da OS ${osCode} atualizado para A Caminho!`);
        await loadAllData();
      } else if (action === 'complete') {
        await api(`/api/admin/bookings/${encodeURIComponent(osCode)}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: 'concluido' }),
        });
        showToast(`OS ${osCode} concluída!`);
        await loadAllData();
      } else if (action === 'cancel') {
        if (!confirm(`Cancelar a OS ${osCode} e liberar o horário ${booking.Horario}?`)) return;
        await api(`/api/admin/bookings/${encodeURIComponent(osCode)}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: 'cancelado' }),
        });
        showToast(`OS ${osCode} cancelada e horário liberado.`);
        await loadAllData();
      } else if (action === 'edit') {
        $('eb-os-code').value = booking.ID_OS;
        $('eb-date').value = booking.Data_Servico;
        $('eb-slot').value = booking.Horario;
        $('eb-washer').value = booking.Unidade_Moto;
        $('eb-status-os').value = booking.Status_OS;
        $('eb-veiculo').value = booking.Veiculo;
        $('eb-placa').value = booking.Placa;
        $('eb-endereco').value = booking.Endereco;
        $('eb-error').classList.add('hidden');
        $('modal-edit-booking-title').textContent = `Reagendar / Editar OS ${booking.ID_OS}`;
        openModal('modal-edit-booking');
      } else if (action === 'copy-links') {
        const text = `OS ${booking.ID_OS} (${booking.Cliente_Nome})\n• A Caminho: ${booking.actionLinks.aCaminhoUrl}\n• Concluir: ${booking.actionLinks.concluirUrl}`;
        await navigator.clipboard.writeText(text);
        showToast('Links operacionais do lavador copiados!');
      } else if (action === 'photos') {
        await openOsPhotosModal(booking);
      }
    } catch (err) {
      showToast(err.message || 'Falha ao executar ação.', 'error');
    }
  }

  async function openOsPhotosModal(booking) {
    $('modal-photos-title').textContent = `📸 Fotos da OS ${booking.ID_OS}`;
    $('modal-photos-subtitle').textContent = `${booking.Cliente_Nome} • ${booking.Veiculo} (${booking.Placa}) • ${formatISOToBR(booking.Data_Servico)} ${booking.Horario}`;
    $('mp-before-grid').innerHTML = `<div class="empty-state">Carregando...</div>`;
    $('mp-after-grid').innerHTML = `<div class="empty-state">Carregando...</div>`;
    openModal('modal-os-photos');

    try {
      const data = await api(`/api/admin/bookings/${encodeURIComponent(booking.ID_OS)}/photos`);
      const before = (data.photos || []).filter((p) => p.stage === 'before');
      const after = (data.photos || []).filter((p) => p.stage === 'after');
      const req = data.requiredPerStage || 4;

      $('mp-before-count').textContent = `${before.length}/${req}`;
      $('mp-after-count').textContent = `${after.length}/${req}`;

      const renderGrid = (items) =>
        items.length === 0
          ? `<div class="empty-state">Nenhuma foto enviada nesta etapa ainda.</div>`
          : items
              .map((p) => {
                const url = `${API_BASE}${p.relativeUrl}`;
                return `
                  <a class="admin-photo-thumb" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="Abrir foto em tamanho real (${escapeHtml(p.uploadedAt)})">
                    <img src="${escapeHtml(url)}" alt="Foto OS ${escapeHtml(booking.ID_OS)}" loading="lazy" />
                  </a>
                `;
              })
              .join('');

      $('mp-before-grid').innerHTML = renderGrid(before);
      $('mp-after-grid').innerHTML = renderGrid(after);
    } catch (err) {
      $('mp-before-grid').innerHTML = `<div class="alert-error">${escapeHtml(err.message || 'Erro ao carregar fotos.')}</div>`;
      $('mp-after-grid').innerHTML = '';
    }
  }

  async function expireStalePix() {
    try {
      const res = await api('/api/admin/bookings/expire-stale', {
        method: 'POST',
        body: JSON.stringify({ maxAgeMinutes: 30 }),
      });
      if (res.expiredCount > 0) {
        showToast(`${res.expiredCount} reserva(s) expirada(s) liberadas!`);
        await loadAllData();
      } else {
        showToast('Nenhum Pix pendente com mais de 30 minutos.');
      }
    } catch (err) {
      showToast(err.message || 'Erro ao expirar pendências.', 'error');
    }
  }

  function exportBookingsCSV() {
    const list = getFilteredBookings();
    if (list.length === 0) {
      showToast('Não há agendamentos filtrados para exportar.', 'error');
      return;
    }

    const headers = [
      'ID_OS', 'Data_Criacao', 'Data_Servico', 'Horario', 'Cliente_Nome', 'Cliente_Whats',
      'Endereco', 'Veiculo', 'Placa', 'Servico', 'Extras_Adicionais', 'Cupom_Aplicado',
      'Valor_Total', 'Status_Pagamento', 'Unidade_Moto', 'Comissao_Lavador', 'Status_OS',
    ];

    const csvEscape = (v) => {
      let str = String(v ?? '');
      // Neutraliza CSV / Excel formula injection (=, +, -, @, tab, CR)
      if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
      }
      return `"${str.replace(/"/g, '""')}"`;
    };
    const rows = [
      headers.join(';'),
      ...list.map((b) => headers.map((h) => csvEscape(b[h])).join(';')),
    ];

    const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ecojato-agendamentos-${state.month || state.todayIso}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast(`CSV exportado com ${list.length} registro(s)!`);
  }

  async function loadManualBookingSlots(dateIso) {
    if (!dateIso) return;
    const select = $('mb-slot-select');
    select.innerHTML = `<option value="">Carregando horários...</option>`;
    try {
      const data = await fetch(`${API_BASE}/api/availability?date=${encodeURIComponent(dateIso)}`).then((r) =>
        r.json()
      );
      if (!data.availableSlots || data.availableSlots.length === 0) {
        select.innerHTML = `<option value="">Sem horários livres (${escapeHtml(data.dayBlockedReason || 'agenda fechada')})</option>`;
        return;
      }
      select.innerHTML = data.availableSlots
        .map((s) => `<option value="${s}">${s}</option>`)
        .join('');
    } catch {
      select.innerHTML = `<option value="">Erro ao consultar horários</option>`;
    }
  }

  // ===========================================================================
  // TAB 3: Blocks Visual Grid (Days, Periods & Individual Slots)
  // ===========================================================================

  function renderBlockQuickDates() {
    if (!state.todayIso) return;
    const items = [
      { label: 'Hoje', iso: state.todayIso },
      { label: 'Amanhã', iso: addDaysISO(state.todayIso, 1) },
      { label: formatISOToBR(addDaysISO(state.todayIso, 2)).slice(0, 5), iso: addDaysISO(state.todayIso, 2) },
      { label: formatISOToBR(addDaysISO(state.todayIso, 3)).slice(0, 5), iso: addDaysISO(state.todayIso, 3) },
    ];

    $('block-quick-dates').innerHTML = items
      .map(
        (it) => `
        <button type="button" class="quick-date-btn ${state.selectedBlockDate === it.iso ? 'active' : ''}" data-block-date="${it.iso}">
          ${it.label}
        </button>
      `
      )
      .join('');
  }

  async function loadBlockDayGrid(dateIso) {
    if (!dateIso) return;
    state.selectedBlockDate = dateIso;
    $('block-date-picker').value = dateIso;
    $('block-day-label').textContent = `(${formatISOToBR(dateIso)})`;
    renderBlockQuickDates();

    try {
      const grid = await api(`/api/admin/blocks/day?date=${encodeURIComponent(dateIso)}`);
      state.blockDayGrid = grid;
      renderBlockDayGrid();
    } catch (err) {
      showToast(err.message || 'Erro ao carregar grade do dia.', 'error');
    }
  }

  function renderBlockDayGrid() {
    const grid = state.blockDayGrid;
    if (!grid) return;

    $('toggle-dia-todo').classList.toggle('blocked', grid.hasFullDayBlock);
    $('toggle-manha').classList.toggle('blocked', grid.hasMorningBlock);
    $('toggle-tarde').classList.toggle('blocked', grid.hasAfternoonBlock);

    $('block-slots-grid').innerHTML = grid.slots
      .map((s) => {
        const isDirect = Boolean(s.directBlock);
        const isPeriodBlocked = !isDirect && (grid.hasFullDayBlock || (grid.hasMorningBlock && ['08:00', '09:30', '11:00'].includes(s.slot)) || (grid.hasAfternoonBlock && ['13:30', '15:00', '16:30', '18:00'].includes(s.slot)));

        let tileClass = '';
        let statusHtml = '<span style="color:#059669;">● Livre (clique p/ bloquear)</span>';
        if (isDirect) {
          tileClass = 'is-direct-blocked';
          statusHtml = `<span style="color:#b91c1c;">🚫 Bloqueado (desbloquear)</span>`;
        } else if (isPeriodBlocked) {
          tileClass = 'is-period-blocked';
          statusHtml = `<span style="color:#6b7280;">🔒 Bloqueado pelo período</span>`;
        } else if (!s.available) {
          statusHtml = `<span style="color:#b45309;">⚠️ ${escapeHtml(s.blockedReason || 'Indisponível')}</span>`;
        }

        return `
          <button type="button" class="slot-tile ${tileClass}" data-slot-toggle="${s.slot}" data-is-direct="${isDirect ? '1' : '0'}">
            <div class="slot-tile-time">
              <span>${s.slot}</span>
              <span>${isDirect ? '🔒' : s.available ? '✓' : '•'}</span>
            </div>
            <div class="slot-tile-status">${statusHtml}</div>
            <div class="slot-tile-cap">
              Agendados: ${s.bookingsCount}/${s.capacity}
              ${s.directBlock?.Motivo ? `• ${escapeHtml(s.directBlock.Motivo)}` : ''}
            </div>
          </button>
        `;
      })
      .join('');
  }

  function renderBlocksList() {
    const el = $('blocks-list');
    if (state.blocks.length === 0) {
      el.innerHTML = `<div class="empty-state">Nenhum bloqueio cadastrado na agenda.</div>`;
      return;
    }

    const periodLabel = (p) => {
      if (p === 'DIA_TODO') return '🚫 Dia Todo';
      if (p === 'MANHA') return '🌅 Manhã';
      if (p === 'TARDE') return '🌇 Tarde';
      return `🕒 Horário ${p}`;
    };

    el.innerHTML = state.blocks
      .map(
        (b) => `
        <div class="block-item">
          <div>
            <strong>${formatISOToBR(b.Data)} — ${periodLabel(b.Periodo)}</strong>
            <div class="cell-sub">${escapeHtml(b.Motivo)}</div>
          </div>
          <div style="display:flex; gap:6px;">
            <button class="btn btn-outline btn-xs" data-inspect-block-date="${escapeHtml(b.Data)}">Ver dia</button>
            <button class="btn btn-danger btn-xs" data-delete-block-date="${escapeHtml(b.Data)}" data-delete-block-period="${escapeHtml(b.Periodo)}">Remover</button>
          </div>
        </div>
      `
      )
      .join('');
  }

  async function togglePeriodOrSlotBlock(periodo, currentlyBlocked) {
    const date = state.selectedBlockDate;
    const motivo = $('block-reason-input').value.trim() || 'Bloqueio operacional';
    try {
      if (currentlyBlocked) {
        await api('/api/admin/blocks', {
          method: 'DELETE',
          body: JSON.stringify({ data: date, periodo }),
        });
        showToast(`Bloqueio ${periodo} de ${formatISOToBR(date)} removido!`);
      } else {
        await api('/api/admin/blocks', {
          method: 'POST',
          body: JSON.stringify({ data: date, periodo, motivo }),
        });
        showToast(`${periodo} bloqueado em ${formatISOToBR(date)}!`);
      }
      await loadAllData();
    } catch (err) {
      showToast(err.message || 'Erro ao alterar bloqueio.', 'error');
    }
  }

  // ===========================================================================
  // TAB 4: Coupons
  // ===========================================================================

  function renderCouponsList() {
    const el = $('coupons-list');
    if (state.coupons.length === 0) {
      el.innerHTML = `<div class="empty-state">Nenhum cupom cadastrado.</div>`;
      return;
    }

    el.innerHTML = state.coupons
      .map(
        (c) => `
        <div class="coupon-item">
          <div>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <span class="coupon-code-pill">${escapeHtml(c.codigo)}</span>
              <strong>${c.tipo === 'PORCENTAGEM' ? `${c.valor}% OFF` : `${formatBRL(c.valor)} OFF`}</strong>
              <span class="status-badge st-${escapeHtml(c.status)}">${escapeHtml(c.status)}</span>
            </div>
            <div class="cell-sub" style="margin-top:6px;">
              Usos confirmados: <strong>${c.usesConfirmed}</strong> (total: ${c.usesTotal}) • Receita gerada: <strong>${formatBRL(c.revenueGenerated)}</strong>
            </div>
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button class="btn btn-outline btn-xs" data-coupon-edit="${escapeHtml(c.codigo)}">✏️ Editar</button>
            <button class="btn btn-outline btn-xs" data-coupon-toggle="${escapeHtml(c.codigo)}">
              ${c.status === 'ativo' ? '⏸️ Pausar' : '▶️ Ativar'}
            </button>
            <button class="btn btn-danger btn-xs" data-coupon-delete="${escapeHtml(c.codigo)}">Excluir</button>
          </div>
        </div>
      `
      )
      .join('');
  }

  // ===========================================================================
  // TAB 5: Washers
  // ===========================================================================

  function renderWashersGrid() {
    const el = $('washers-grid');
    if (state.washers.length === 0) {
      el.innerHTML = `<div class="empty-state">Nenhum lavador cadastrado.</div>`;
      return;
    }

    el.innerHTML = state.washers
      .map((w) => {
        const fullName = `${w.Nome} ${w.Sobrenome}`.trim();
        const initials = fullName
          .split(/\s+/)
          .slice(0, 2)
          .map((p) => p[0] || '')
          .join('')
          .toUpperCase();
        const m = w.metrics || {
          confirmedCount: 0,
          completedCount: 0,
          goalLimit: 50,
          progressPercent: 0,
          isWithinFixedSalaryGoal: true,
          totalCommission: 0,
          totalRevenue: 0,
          statusLabel: '0/50 — Salário Fixo',
        };

        const phoneDigits = String(w.Telefone || '').replace(/\D/g, '');
        const hasInvalidPlaceholderPhone =
          phoneDigits.length < 10 || /99999000\d$/.test(phoneDigits);

        return `
          <div class="washer-card">
            <div class="washer-card-top">
              <div class="washer-avatar">
                ${w.Foto_URL ? `<img src="${escapeHtml(w.Foto_URL)}" alt="${escapeHtml(fullName)}" />` : escapeHtml(initials)}
              </div>
              <div style="flex:1; min-width:0;">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
                  <strong>${escapeHtml(fullName)}</strong>
                  <span class="status-badge st-${escapeHtml(w.Status)}">${escapeHtml(w.Status)}</span>
                </div>
                <div class="cell-sub"><strong>${escapeHtml(w.ID_Moto)}</strong> • ${escapeHtml(w.Moto_Modelo)} ${escapeHtml(w.Cor)} (${escapeHtml(w.Placa || 's/ placa')})</div>
              </div>
            </div>

            <div class="washer-details">
              <div>📱 ${escapeHtml(w.Telefone || 'Sem telefone')}</div>
              <div>✉️ ${escapeHtml(w.Email || 'Sem e-mail')}</div>
              ${
                hasInvalidPlaceholderPhone && w.Status === 'ativo'
                  ? `<div style="margin-top:6px;padding:6px 8px;border-radius:8px;background:#fef3c7;color:#92400e;font-size:12px;font-weight:600;">⚠️ Número de WhatsApp de teste/incompleto — cadastre o telefone real para receber alertas e o resumo das 07:50.</div>`
                  : ''
              }
            </div>

            <div>
              <div class="progress-meta" style="margin-bottom:5px;">
                <span>Meta do ciclo (${state.month})</span>
                <strong>${m.confirmedCount}/${m.goalLimit}</strong>
              </div>
              <div class="progress-bar-bg">
                <div class="progress-bar-fill ${m.isWithinFixedSalaryGoal ? '' : 'unlocked'}" style="width:${m.progressPercent}%"></div>
              </div>
              <div class="progress-meta">
                <span>${escapeHtml(m.statusLabel)}</span>
                <strong>Receita: ${formatBRL(m.totalRevenue)}</strong>
              </div>
              <div class="progress-meta" style="margin-top:4px;">
                <span>Comissão Lavagens: <strong>${formatBRL(m.washBaseCommission || 0)}</strong> • Extras Campo: <strong style="color:#059669;">${formatBRL(m.fieldExtrasCommission || 0)}</strong></span>
                <strong>Total a pagar: ${formatBRL(m.totalCommission || 0)}</strong>
              </div>
            </div>

            <div class="washer-card-actions">
              ${
                m.portalMagicLink
                  ? `<button class="btn btn-primary btn-xs" data-washer-copy-link="${escapeHtml(m.portalMagicLink)}">🔗 Link Painel</button>`
                  : ''
              }
              <button class="btn btn-outline btn-xs" data-washer-briefing="${escapeHtml(w.ID_Moto)}">☀️ Enviar Agenda</button>
              <button class="btn btn-outline btn-xs" data-washer-edit="${escapeHtml(w.ID_Moto)}">✏️ Editar</button>
              <button class="btn btn-outline btn-xs" data-washer-toggle="${escapeHtml(w.ID_Moto)}">
                ${w.Status === 'ativo' ? '⏸️ Desativar' : '▶️ Ativar'}
              </button>
              <button class="btn btn-danger btn-xs" data-washer-delete="${escapeHtml(w.ID_Moto)}">Excluir</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function openWasherModal(washer = null) {
    $('wf-error').classList.add('hidden');
    if (washer) {
      $('modal-washer-title').textContent = `Editar Lavador ${washer.ID_Moto}`;
      $('wf-id-moto').value = washer.ID_Moto;
      $('wf-id-moto').readOnly = true;
      $('wf-status').value = washer.Status === 'inativo' ? 'inativo' : 'ativo';
      $('wf-nome').value = washer.Nome || '';
      $('wf-sobrenome').value = washer.Sobrenome || '';
      $('wf-telefone').value = washer.Telefone || '';
      $('wf-email').value = washer.Email || '';
      $('wf-moto').value = washer.Moto_Modelo || '';
      $('wf-cor').value = washer.Cor || '';
      $('wf-placa').value = washer.Placa || '';
      $('wf-foto').value = washer.Foto_URL || '';
    } else {
      $('modal-washer-title').textContent = 'Cadastrar Lavador / Unidade Móvel';
      $('washer-form').reset();
      $('wf-id-moto').readOnly = false;
      $('wf-status').value = 'ativo';
    }
    openModal('modal-washer');
  }

  // ===========================================================================
  // TAB 6: CRM Customers
  // ===========================================================================

  function renderCustomersTable() {
    const customers = state.dashboard?.analytics?.customers || [];
    const search = $('customer-search').value.trim().toLowerCase();
    const onlyReactivation = $('filter-reactivation-only').checked;

    const filtered = customers.filter((c) => {
      if (onlyReactivation && !c.precisaReativacao) return false;
      if (search) {
        const hay = [c.clienteNome, c.clienteWhats, ...c.veiculos, ...c.placas, c.ultimoEndereco]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      $('customers-tbody').innerHTML = `
        <tr><td colspan="6"><div class="empty-state">Nenhum cliente encontrado.</div></td></tr>
      `;
      return;
    }

    $('customers-tbody').innerHTML = filtered
      .map((c) => {
        const digits = String(c.clienteWhats || '').replace(/\D/g, '');
        const linkPart = c.magicLink
          ? `\n\n⚡ Se quiser já reservar pelo site com seus dados preenchidos em 1 clique:\n${c.magicLink}`
          : '';
        const msg = encodeURIComponent(
          `Olá ${c.clienteNome}! Tudo bem? Aqui é da Eco Jato Delivery 💧 Passando pra ver se já está na hora de dar aquele trato no seu ${c.veiculos[0] || 'carro'} aí no conforto de casa!${linkPart}`
        );
        const waUrl = digits ? `https://wa.me/${digits}?text=${msg}` : '';

        return `
          <tr>
            <td>
              <div class="cell-main">${escapeHtml(c.clienteNome)}</div>
              <div class="cell-sub">📱 ${escapeHtml(c.clienteWhats)}</div>
              <div class="cell-sub">📍 ${escapeHtml(c.ultimoEndereco)}</div>
            </td>
            <td>
              <div class="cell-main">${escapeHtml(c.veiculos.join(', ') || '-')}</div>
              <div class="cell-sub">${escapeHtml(c.placas.join(', '))}</div>
            </td>
            <td>
              <div class="cell-main">${c.lavagensConfirmadas} confirmada(s)</div>
              <div class="cell-sub">${c.totalAgendamentos} agendamento(s) no total</div>
            </td>
            <td><strong>${formatBRL(c.totalGasto)}</strong></td>
            <td>
              <div>${c.ultimaLavagem ? formatISOToBR(c.ultimaLavagem) : 'Sem confirmada'}</div>
              ${
                c.diasSemLavar !== null
                  ? `<div class="cell-sub">${c.diasSemLavar === 0 ? 'Hoje' : `Há ${c.diasSemLavar} dia(s)`}</div>`
                  : ''
              }
            </td>
            <td>
              ${
                c.precisaReativacao
                  ? `<span class="status-badge st-aguardando_pagamento" style="margin-bottom:6px;">⚠️ Reativar</span><br/>`
                  : ''
              }
              ${
                waUrl
                  ? `<a class="btn btn-outline btn-xs" href="${waUrl}" target="_blank" rel="noopener">💬 Chamar no WhatsApp</a>`
                  : '-'
              }
            </td>
          </tr>
        `;
      })
      .join('');
  }

  // ===========================================================================
  // TAB 7: Logs & Integrations
  // ===========================================================================

  async function loadLogs() {
    try {
      const data = await api('/api/admin/logs');
      state.logs = data;
      renderLogs();
    } catch (err) {
      showToast(err.message || 'Erro ao carregar logs.', 'error');
    }
  }

  function renderLogs() {
    if (!state.logs) return;
    const { integrations, notifications, calendarEvents } = state.logs;

    const checks = [
      { name: 'Banco de Dados', ok: !integrations.demoMode && integrations.googleSheetsConfigured, label: integrations.storage === 'google-sheets' ? 'Google Sheets' : 'Demo Local JSON' },
      { name: 'Google Agenda', ok: integrations.googleCalendarConfigured, label: integrations.googleCalendarConfigured ? 'Conectado' : 'Simulado (Demo)' },
      { name: 'Mercado Pago Pix', ok: integrations.mercadoPagoConfigured, label: integrations.mercadoPagoConfigured ? 'Chave ativa' : 'Pix Simulado' },
      { name: 'Agente IA Gemini', ok: integrations.geminiConfigured, label: integrations.geminiConfigured ? integrations.geminiModel : 'Simulador Consultivo' },
      { name: 'WhatsApp Gateway', ok: integrations.whatsappProvider !== 'mock', label: integrations.whatsappProvider.toUpperCase() },
      { name: 'E-mail Lavador (SMTP)', ok: integrations.smtpConfigured, label: integrations.smtpConfigured ? 'SMTP Ativo' : 'Mock Console' },
    ];

    $('integrations-grid').innerHTML = checks
      .map(
        (c) => `
        <div class="int-card">
          <div>
            <strong>${escapeHtml(c.name)}</strong>
            <div class="cell-sub">${escapeHtml(c.label)}</div>
          </div>
          <span class="status-badge ${c.ok ? 'st-ativo' : 'st-aguardando_pagamento'}">
            ${c.ok ? '✓ Ativo' : 'Demo'}
          </span>
        </div>
      `
      )
      .join('');

    $('logs-notifications').innerHTML =
      notifications.length === 0
        ? `<div class="empty-state">Nenhuma notificação disparada nesta sessão do servidor.</div>`
        : notifications
            .map(
              (n) => `
            <div class="log-entry">
              <div style="display:flex; justify-content:space-between; gap:8px;">
                <strong>${n.channel === 'email' ? '✉️ E-mail' : '💬 WhatsApp'} → ${escapeHtml(n.to)}</strong>
                <span class="cell-sub">${escapeHtml(formatDateTimeBR(n.sentAt || n.timestamp || ''))}</span>
              </div>
              ${n.subject ? `<div class="cell-sub"><strong>${escapeHtml(n.subject)}</strong></div>` : ''}
              <pre>${escapeHtml(n.body)}</pre>
            </div>
          `
            )
            .join('');

    $('logs-calendar').innerHTML =
      calendarEvents.length === 0
        ? `<div class="empty-state">Nenhum evento de Agenda criado nesta sessão.</div>`
        : calendarEvents
            .map(
              (ev) => `
            <div class="log-entry">
              <strong>📅 ${escapeHtml(ev.summary)}</strong>
              <div class="cell-sub">${escapeHtml(ev.start)} → ${escapeHtml(ev.end)}</div>
              <pre>${escapeHtml(ev.description)}</pre>
            </div>
          `
            )
            .join('');
  }

  // ===========================================================================
  // Event Bindings
  // ===========================================================================

  function bindEvents() {
    // Login form
    $('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('login-error').classList.add('hidden');
      const btn = $('login-submit-btn');
      btn.disabled = true;
      try {
        const password = $('admin-password').value;
        const data = await api('/api/admin/login', {
          method: 'POST',
          body: JSON.stringify({ password }),
        });
        state.token = data.token;
        localStorage.setItem(TOKEN_KEY, data.token);
        renderAdminUser(data.user);
        $('admin-password').value = '';
        showAppShell();
        await loadAllData();
        showToast('Bem-vindo ao Painel Gestor!');
      } catch (err) {
        $('login-error').textContent = err.message || 'Senha inválida.';
        $('login-error').classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });

    // Sidebar & nav
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });
    document.querySelectorAll('[data-jump-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.jumpTab));
    });
    $('open-sidebar-btn').addEventListener('click', openSidebar);
    $('close-sidebar-btn').addEventListener('click', closeSidebar);
    $('sidebar-backdrop').addEventListener('click', closeSidebar);
    $('logout-btn').addEventListener('click', () => logout(true));

    // Topbar controls
    $('refresh-all-btn').addEventListener('click', async () => {
      await loadAllData();
      showToast('Dados atualizados!');
    });
    $('global-month-input').addEventListener('change', (e) => {
      state.month = e.target.value;
      loadAllData();
    });

    // Stale Pix buttons & Payment Settings toggles
    $('overview-expire-stale-btn').addEventListener('click', expireStalePix);
    $('expire-stale-btn').addEventListener('click', expireStalePix);
    ['setting-allow-deferred', 'setting-allow-postpaid-new', 'setting-auto-charge-enroute'].forEach(
      (id) => {
        $(id).addEventListener('change', async () => {
          try {
            const payload = {
              allowBookingWithoutPrepayment: $('setting-allow-deferred').checked,
              allowPostpaidForNewCustomers: $('setting-allow-postpaid-new').checked,
              autoChargeOnEnRoute: $('setting-auto-charge-enroute').checked,
            };
            const res = await api('/api/admin/settings', {
              method: 'PATCH',
              body: JSON.stringify(payload),
            });
            if (state.dashboard) state.dashboard.settings = res.settings;
            showToast('💳 Regras de pagamento atualizadas!');
          } catch (err) {
            showToast(err.message || 'Erro ao salvar configuração.', 'error');
            await loadAllData();
          }
        });
      }
    );

    // Bookings filters & actions
    ['filter-search', 'filter-status', 'filter-payment', 'filter-washer', 'filter-date'].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', renderBookingsTable);
      el.addEventListener('change', renderBookingsTable);
    });
    $('clear-filters-btn').addEventListener('click', () => {
      $('filter-search').value = '';
      $('filter-status').value = 'todos';
      if ($('filter-payment')) $('filter-payment').value = 'todos';
      $('filter-washer').value = 'TODOS';
      $('filter-date').value = '';
      renderBookingsTable();
    });
    $('export-csv-btn').addEventListener('click', exportBookingsCSV);

    const backupBtn = $('download-backup-btn');
    if (backupBtn) {
      backupBtn.addEventListener('click', async () => {
        backupBtn.disabled = true;
        try {
          const res = await fetch(`${API_BASE}/api/admin/backup`, {
            headers: state.token ? { Authorization: `Bearer ${state.token}` } : {},
          });
          if (res.status === 401) {
            logout(false);
            throw new Error('Sessão expirada. Faça login novamente.');
          }
          if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.error || `Erro HTTP ${res.status}`);
          }
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `ecojato-backup-${state.todayIso || new Date().toISOString().slice(0, 10)}.json`;
          a.click();
          URL.revokeObjectURL(url);
          showToast('💾 Backup JSON baixado com sucesso!');
        } catch (err) {
          showToast(err.message || 'Erro ao baixar backup.', 'error');
        } finally {
          backupBtn.disabled = false;
        }
      });
    }

    $('bookings-tbody').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-booking-action]');
      if (!btn) return;
      handleBookingAction(btn.dataset.bookingAction, btn.dataset.os);
    });

    // Manual booking modal
    $('open-new-booking-btn').addEventListener('click', () => {
      $('new-booking-form').reset();
      $('mb-error').classList.add('hidden');
      const tomorrow = addDaysISO(state.todayIso, 1);
      $('mb-date-input').value = tomorrow;
      loadManualBookingSlots(tomorrow);
      openModal('modal-new-booking');
    });
    $('mb-date-input').addEventListener('change', (e) => loadManualBookingSlots(e.target.value));
    $('new-booking-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('mb-error').classList.add('hidden');
      const submitBtn = $('mb-submit-btn');
      if (submitBtn) submitBtn.disabled = true;
      const fd = new FormData(e.target);
      const payload = {
        clienteNome: String(fd.get('clienteNome') || '').trim(),
        clienteWhats: String(fd.get('clienteWhats') || '').trim(),
        endereco: String(fd.get('endereco') || '').trim(),
        veiculo: String(fd.get('veiculo') || '').trim(),
        placa: String(fd.get('placa') || '').trim().toUpperCase(),
        servico: String(fd.get('servico') || ''),
        extras: fd.getAll('extras').map(String),
        data: String(fd.get('data') || ''),
        horario: String(fd.get('horario') || ''),
        cupom: String(fd.get('cupom') || '').trim() || undefined,
        unidadeMoto: String(fd.get('unidadeMoto') || '').trim() || undefined,
        paymentMode: String(fd.get('paymentMode') || 'antes_servico'),
        markAsPaid: $('mb-mark-paid').checked,
      };
      try {
        const res = await api('/api/admin/bookings', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        closeModal('modal-new-booking');
        const modeToast =
          payload.paymentMode === 'apos_lavagem'
            ? `OS ${res.osCode} criada (pós-pago — Pix após concluir)!`
            : payload.paymentMode === 'antes_servico'
              ? `OS ${res.osCode} criada (Pix antes de iniciar o serviço)!`
              : `OS ${res.osCode} criada (aguardando Pix)!`;
        showToast(res.confirmedImmediately ? `OS ${res.osCode} criada e confirmada!` : modeToast);
        await loadAllData();
      } catch (err) {
        $('mb-error').textContent = err.message || 'Erro ao criar agendamento.';
        $('mb-error').classList.remove('hidden');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    // Edit booking modal
    $('edit-booking-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('eb-error').classList.add('hidden');
      const submitBtn = e.target.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      const osCode = $('eb-os-code').value;
      const payload = {
        data: $('eb-date').value,
        horario: $('eb-slot').value,
        unidadeMoto: $('eb-washer').value,
        statusOs: $('eb-status-os').value,
        veiculo: $('eb-veiculo').value.trim(),
        placa: $('eb-placa').value.trim().toUpperCase(),
        endereco: $('eb-endereco').value.trim(),
      };
      try {
        await api(`/api/admin/bookings/${encodeURIComponent(osCode)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        closeModal('modal-edit-booking');
        showToast(`OS ${osCode} atualizada!`);
        await loadAllData();
      } catch (err) {
        $('eb-error').textContent = err.message || 'Erro ao atualizar OS.';
        $('eb-error').classList.remove('hidden');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    // Blocks tab
    $('block-date-picker').addEventListener('change', (e) => loadBlockDayGrid(e.target.value));
    $('block-quick-dates').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-block-date]');
      if (btn) loadBlockDayGrid(btn.dataset.blockDate);
    });
    ['toggle-dia-todo', 'toggle-manha', 'toggle-tarde'].forEach((id) => {
      $(id).addEventListener('click', () => {
        const period = $(id).dataset.period;
        const isBlocked = $(id).classList.contains('blocked');
        togglePeriodOrSlotBlock(period, isBlocked);
      });
    });
    $('block-slots-grid').addEventListener('click', (e) => {
      const tile = e.target.closest('[data-slot-toggle]');
      if (!tile) return;
      togglePeriodOrSlotBlock(tile.dataset.slotToggle, tile.dataset.isDirect === '1');
    });
    $('blocks-list').addEventListener('click', async (e) => {
      const inspectBtn = e.target.closest('[data-inspect-block-date]');
      if (inspectBtn) {
        loadBlockDayGrid(inspectBtn.dataset.inspectBlockDate);
        return;
      }
      const delBtn = e.target.closest('[data-delete-block-date]');
      if (delBtn) {
        try {
          await api('/api/admin/blocks', {
            method: 'DELETE',
            body: JSON.stringify({
              data: delBtn.dataset.deleteBlockDate,
              periodo: delBtn.dataset.deleteBlockPeriod,
            }),
          });
          showToast('Bloqueio removido!');
          await loadAllData();
        } catch (err) {
          showToast(err.message || 'Erro ao remover bloqueio.', 'error');
        }
      }
    });

    // Coupons tab
    $('coupon-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const submitBtn = e.target.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      const payload = {
        codigo: $('coupon-code').value.trim().toUpperCase(),
        tipo: $('coupon-type').value,
        valor: Number($('coupon-value').value),
        status: $('coupon-status').value,
      };
      try {
        await api('/api/admin/coupons', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        $('coupon-form').reset();
        $('coupon-code').readOnly = false;
        $('coupon-form-title').textContent = 'Novo Cupom Promocional';
        showToast(`Cupom ${payload.codigo} salvo!`);
        await loadAllData();
      } catch (err) {
        showToast(err.message || 'Erro ao salvar cupom.', 'error');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });
    $('reset-coupon-form-btn').addEventListener('click', () => {
      $('coupon-form').reset();
      $('coupon-code').readOnly = false;
      $('coupon-form-title').textContent = 'Novo Cupom Promocional';
    });
    $('coupons-list').addEventListener('click', async (e) => {
      const editBtn = e.target.closest('[data-coupon-edit]');
      if (editBtn) {
        const c = state.coupons.find((item) => item.codigo === editBtn.dataset.couponEdit);
        if (c) {
          $('coupon-form-title').textContent = `Editando Cupom ${c.codigo}`;
          $('coupon-code').value = c.codigo;
          $('coupon-code').readOnly = true;
          $('coupon-type').value = c.tipo;
          $('coupon-value').value = String(c.valor);
          $('coupon-status').value = c.status;
          $('coupon-value').focus();
        }
        return;
      }
      const toggleBtn = e.target.closest('[data-coupon-toggle]');
      if (toggleBtn) {
        try {
          const res = await api(
            `/api/admin/coupons/${encodeURIComponent(toggleBtn.dataset.couponToggle)}/toggle`,
            { method: 'PATCH' }
          );
          showToast(`Cupom ${res.coupon.Codigo} agora está ${res.coupon.Status}.`);
          await loadAllData();
        } catch (err) {
          showToast(err.message || 'Erro ao alternar cupom.', 'error');
        }
        return;
      }
      const delBtn = e.target.closest('[data-coupon-delete]');
      if (delBtn) {
        const code = delBtn.dataset.couponDelete;
        if (!confirm(`Excluir permanentemente o cupom ${code}?`)) return;
        try {
          await api(`/api/admin/coupons/${encodeURIComponent(code)}`, { method: 'DELETE' });
          showToast(`Cupom ${code} excluído.`);
          await loadAllData();
        } catch (err) {
          showToast(err.message || 'Erro ao excluir cupom.', 'error');
        }
      }
    });

    // Washers tab
    $('open-new-washer-btn').addEventListener('click', () => openWasherModal(null));
    $('send-daily-briefing-btn').addEventListener('click', async () => {
      if (!confirm('Enviar agora o resumo de agendamentos de hoje no WhatsApp de todos os lavadores ativos?')) return;
      try {
        const res = await api('/api/admin/washers/send-daily-briefing', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        const failed = (res.results || []).filter((r) => r.status === 'error' || r.status === 'no_phone');
        if (res.sentCount > 0 && failed.length === 0) {
          showToast(`☀️ Resumo enviado para ${res.sentCount} lavador(es)!`);
        } else if (res.sentCount > 0) {
          showToast(`☀️ Enviado para ${res.sentCount} lavador(es), mas ${failed.length} falharam. Verifique os telefones.`, 'error');
        } else {
          const reason = failed[0]?.error || 'Nenhum lavador ativo com WhatsApp válido recebeu o envio.';
          showToast(`⚠️ Falha ao enviar resumo: ${reason}`, 'error');
        }
      } catch (err) {
        showToast(err.message || 'Erro ao disparar resumo diário.', 'error');
      }
    });
    $('washers-grid').addEventListener('click', async (e) => {
      const copyLinkBtn = e.target.closest('[data-washer-copy-link]');
      if (copyLinkBtn) {
        try {
          await navigator.clipboard.writeText(copyLinkBtn.dataset.washerCopyLink);
          showToast('🔗 Link direto do Painel do Lavador copiado!');
        } catch {
          showToast('Não foi possível copiar o link.', 'error');
        }
        return;
      }
      const briefingBtn = e.target.closest('[data-washer-briefing]');
      if (briefingBtn) {
        const idMoto = briefingBtn.dataset.washerBriefing;
        try {
          const res = await api('/api/admin/washers/send-daily-briefing', {
            method: 'POST',
            body: JSON.stringify({ idMoto }),
          });
          const item = (res.results || [])[0];
          if (res.sentCount > 0) {
            showToast(`☀️ Agenda de hoje enviada para ${idMoto}!`);
          } else {
            const reason =
              item?.error ||
              (item?.status === 'no_phone'
                ? 'Lavador sem WhatsApp cadastrado.'
                : 'Lavador inativo ou sem WhatsApp válido.');
            showToast(`⚠️ Não foi possível enviar para ${idMoto}: ${reason}`, 'error');
          }
        } catch (err) {
          showToast(err.message || 'Erro ao enviar agenda.', 'error');
        }
        return;
      }
      const editBtn = e.target.closest('[data-washer-edit]');
      if (editBtn) {
        const w = state.washers.find((item) => item.ID_Moto === editBtn.dataset.washerEdit);
        if (w) openWasherModal(w);
        return;
      }
      const toggleBtn = e.target.closest('[data-washer-toggle]');
      if (toggleBtn) {
        try {
          const res = await api(
            `/api/admin/washers/${encodeURIComponent(toggleBtn.dataset.washerToggle)}/toggle`,
            { method: 'PATCH' }
          );
          showToast(`Unidade ${res.washer.ID_Moto} agora está ${res.washer.Status}.`);
          await loadAllData();
        } catch (err) {
          showToast(err.message || 'Erro ao alternar lavador.', 'error');
        }
        return;
      }
      const delBtn = e.target.closest('[data-washer-delete]');
      if (delBtn) {
        const id = delBtn.dataset.washerDelete;
        if (!confirm(`Excluir a unidade ${id}?`)) return;
        try {
          await api(`/api/admin/washers/${encodeURIComponent(id)}`, { method: 'DELETE' });
          showToast(`Unidade ${id} removida.`);
          await loadAllData();
        } catch (err) {
          showToast(err.message || 'Erro ao remover lavador.', 'error');
        }
      }
    });

    $('washer-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      $('wf-error').classList.add('hidden');
      const submitBtn = e.target.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      const payload = {
        ID_Moto: $('wf-id-moto').value.trim() || undefined,
        Nome: $('wf-nome').value.trim(),
        Sobrenome: $('wf-sobrenome').value.trim(),
        Telefone: $('wf-telefone').value.trim(),
        Email: $('wf-email').value.trim(),
        Moto_Modelo: $('wf-moto').value.trim(),
        Cor: $('wf-cor').value.trim(),
        Placa: $('wf-placa').value.trim().toUpperCase(),
        Foto_URL: $('wf-foto').value.trim(),
        Status: $('wf-status').value,
      };
      try {
        const res = await api('/api/admin/washers', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        closeModal('modal-washer');
        showToast(`Lavador ${res.washer.ID_Moto} salvo!`);
        await loadAllData();
      } catch (err) {
        $('wf-error').textContent = err.message || 'Erro ao salvar lavador.';
        $('wf-error').classList.remove('hidden');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    // CRM filters
    $('customer-search').addEventListener('input', renderCustomersTable);
    $('filter-reactivation-only').addEventListener('change', renderCustomersTable);

    // Close modals
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });
    document.querySelectorAll('.modal-overlay').forEach((overlay) => {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeModal(overlay.id);
      });
    });
  }

  // Init
  bindEvents();
  checkAuthInfo();
  if (state.token) {
    bootAuthenticated();
  } else {
    showLoginScreen();
  }
})();
