/* ==========================================================================
   LoiLai — Core Application Logic (Vanilla JS, Zero Dependencies)
   - Exact cent-based arithmetic to prevent IEEE-754 floating-point drift
   - Monthly compounding (fixed daily target & stop-loss from month start capital)
   - LocalStorage persistence + JSON Export/Import + Service Worker registration
   ========================================================================== */

(function () {
  'use strict';

  const STORAGE_KEY = 'loilai_app_state_v1';

  // =========================================================================
  // Exact Decimal & Formatting Helpers
  // =========================================================================
  function round2(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return 0;
    const rounded = Math.round((num + Number.EPSILON) * 100) / 100;
    return Object.is(rounded, -0) ? 0 : rounded;
  }

  function toCents(usd) {
    const num = Number(usd);
    if (!Number.isFinite(num)) return 0;
    return Math.round((num + Number.EPSILON) * 100);
  }

  function fromCents(cents) {
    const val = cents / 100;
    return Object.is(val, -0) ? 0 : val;
  }

  function addUsd(a, b) {
    return fromCents(toCents(a) + toCents(b));
  }

  function sumEntriesUsd(entries) {
    const totalCents = (entries || []).reduce((acc, item) => acc + toCents(item.amount), 0);
    return fromCents(totalCents);
  }

  function formatNumber(val, decimals = 2) {
    const num = Number(val);
    if (!Number.isFinite(num)) return '0.00';
    return num.toLocaleString('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    });
  }

  function formatUsd(val) {
    const r = round2(val);
    if (r < 0) return `-$${formatNumber(Math.abs(r), 2)}`;
    return `$${formatNumber(r, 2)}`;
  }

  function formatSignedUsd(val) {
    const r = round2(val);
    if (r > 0) return `+$${formatNumber(r, 2)}`;
    if (r < 0) return `-$${formatNumber(Math.abs(r), 2)}`;
    return '$0.00';
  }

  function formatCompactSignedUsd(val) {
    const r = round2(val);
    const abs = Math.abs(r);
    const sign = r > 0 ? '+' : r < 0 ? '-' : '';
    if (abs >= 1000000) return `${sign}$${(abs / 1000000).toFixed(1)}M`;
    if (abs >= 10000) return `${sign}$${(abs / 1000).toFixed(0)}k`;
    if (abs >= 1000) return `${sign}$${(abs / 1000).toFixed(1)}k`;
    if (abs >= 100) return `${sign}$${abs.toFixed(0)}`;
    return `${sign}$${abs.toFixed(2)}`;
  }

  function formatCompactAxisUsd(val) {
    const abs = Math.abs(val);
    if (abs >= 1000000) return `$${(val / 1000000).toFixed(1)}M`;
    if (abs >= 1000) return `$${(val / 1000).toFixed(abs >= 10000 ? 0 : 1)}k`;
    return `$${Math.round(val)}`;
  }

  function formatPct(val, signed = true) {
    const r = round2(val);
    if (!signed) return `${formatNumber(r, 2)}%`;
    if (r > 0) return `+${formatNumber(r, 2)}%`;
    if (r < 0) return `-${formatNumber(Math.abs(r), 2)}%`;
    return '0.00%';
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function getTodayISO() {
    const now = new Date();
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  }

  function formatDateVN(iso) {
    if (!iso || typeof iso !== 'string') return '--/--/----';
    const parts = iso.split('-');
    if (parts.length !== 3) return iso;
    return `${parts[2]}/${parts[1]}/${parts[0]}`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function generateId() {
    return `tx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  // =========================================================================
  // Default State & Persistence
  // =========================================================================
  function createDefaultState() {
    const now = new Date();
    return {
      version: 1,
      settings: {
        dailyTargetPct: 2,
        dailyStopLossPct: 2,
        targetTradingDays: 30
      },
      currentMonth: {
        monthIndex: 1,
        year: now.getFullYear(),
        month: now.getMonth() + 1, // 1..12
        startCapital: 200,
        entries: []
      },
      history: []
    };
  }

  function sanitizeState(raw) {
    const fallback = createDefaultState();
    if (!raw || typeof raw !== 'object') return fallback;

    const s = raw.settings || {};
    const cm = raw.currentMonth || {};

    const dailyTargetPct = Number(s.dailyTargetPct);
    const dailyStopLossPct = Number(s.dailyStopLossPct);
    const targetTradingDays = Number(s.targetTradingDays);

    const cleanSettings = {
      dailyTargetPct: Number.isFinite(dailyTargetPct) && dailyTargetPct > 0 ? round2(dailyTargetPct) : 2,
      dailyStopLossPct: Number.isFinite(dailyStopLossPct) && dailyStopLossPct > 0 ? round2(dailyStopLossPct) : 2,
      targetTradingDays: Number.isInteger(targetTradingDays) && targetTradingDays >= 1 && targetTradingDays <= 31 ? targetTradingDays : 30
    };

    const startCap = Number(cm.startCapital);
    const cleanEntries = Array.isArray(cm.entries)
      ? cm.entries
          .filter((e) => e && typeof e.date === 'string' && Number.isFinite(Number(e.amount)))
          .map((e) => ({
            id: typeof e.id === 'string' && e.id ? e.id : generateId(),
            date: e.date,
            amount: round2(e.amount),
            note: typeof e.note === 'string' ? e.note.slice(0, 100) : '',
            createdAt: e.createdAt || new Date().toISOString()
          }))
      : [];

    const cleanCurrentMonth = {
      monthIndex: Number.isInteger(cm.monthIndex) && cm.monthIndex >= 1 ? cm.monthIndex : 1,
      year: Number.isInteger(cm.year) && cm.year >= 2000 && cm.year <= 2100 ? cm.year : fallback.currentMonth.year,
      month: Number.isInteger(cm.month) && cm.month >= 1 && cm.month <= 12 ? cm.month : fallback.currentMonth.month,
      startCapital: Number.isFinite(startCap) && startCap >= 0 ? round2(startCap) : 200,
      entries: cleanEntries
    };

    const cleanHistory = Array.isArray(raw.history) ? raw.history : [];

    return {
      version: 1,
      settings: cleanSettings,
      currentMonth: cleanCurrentMonth,
      history: cleanHistory
    };
  }

  function loadState() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) {
        const init = createDefaultState();
        saveState(init);
        return init;
      }
      return sanitizeState(JSON.parse(saved));
    } catch (err) {
      console.error('Failed to load state:', err);
      return createDefaultState();
    }
  }

  function saveState(nextState) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextState));
    } catch (err) {
      console.error('Failed to save state:', err);
      showToast('Không thể lưu dữ liệu vào bộ nhớ trình duyệt.', 'error');
    }
  }

  // =========================================================================
  // Core Financial Calculations (Monthly Compounding)
  // =========================================================================
  function computeCurrentMonthMetrics(st) {
    const cm = st.currentMonth;
    const set = st.settings;

    const startCapital = round2(cm.startCapital);
    const totalPnl = sumEntriesUsd(cm.entries);
    const currentCapital = addUsd(startCapital, totalPnl);

    // Fixed daily goals for the whole month based on startCapital
    const dailyTargetUsd = round2(startCapital * (set.dailyTargetPct / 100));
    const dailyStopLossUsd = round2(startCapital * (set.dailyStopLossPct / 100));
    const monthlyTargetUsd = round2(dailyTargetUsd * set.targetTradingDays);

    const growthPct = startCapital > 0 ? round2((totalPnl / startCapital) * 100) : 0;
    const rawProgressPct = monthlyTargetUsd > 0 ? round2((totalPnl / monthlyTargetUsd) * 100) : 0;
    const barProgressPct = Math.max(0, Math.min(100, rawProgressPct));

    // Today's PnL
    const todayISO = getTodayISO();
    const todayEntries = cm.entries.filter((e) => e.date === todayISO);
    const todayPnl = sumEntriesUsd(todayEntries);

    // Real-time Next Month Projections based on currentCapital
    const nextStartCapital = round2(currentCapital);
    const nextEffectiveBase = Math.max(0, nextStartCapital);
    const nextDailyTargetUsd = round2(nextEffectiveBase * (set.dailyTargetPct / 100));
    const nextDailyStopLossUsd = round2(nextEffectiveBase * (set.dailyStopLossPct / 100));

    // Daily grouped map
    const byDate = {};
    for (const entry of cm.entries) {
      if (!byDate[entry.date]) byDate[entry.date] = [];
      byDate[entry.date].push(entry);
    }

    let winDays = 0;
    let lossDays = 0;
    let flatDays = 0;
    for (const dateKey of Object.keys(byDate)) {
      const dayCents = toCents(sumEntriesUsd(byDate[dateKey]));
      if (dayCents > 0) winDays++;
      else if (dayCents < 0) lossDays++;
      else flatDays++;
    }

    const decidedDays = winDays + lossDays;
    const winrate = decidedDays > 0 ? round2((winDays / decidedDays) * 100) : 0;

    return {
      monthLabel: `Tháng ${cm.monthIndex} - ${pad2(cm.month)}/${cm.year}`,
      startCapital,
      totalPnl,
      currentCapital,
      dailyTargetUsd,
      dailyStopLossUsd,
      monthlyTargetUsd,
      growthPct,
      rawProgressPct,
      barProgressPct,
      todayISO,
      todayEntries,
      todayPnl,
      nextStartCapital,
      nextDailyTargetUsd,
      nextDailyStopLossUsd,
      byDate,
      winDays,
      lossDays,
      flatDays,
      winrate
    };
  }

  function computeProjection(startCapital, dailyPct, tradingDays, months) {
    const start = Math.max(0, round2(startCapital));
    const pct = Math.max(0, Number(dailyPct) || 0);
    const days = Math.max(1, Math.min(31, Math.round(Number(tradingDays) || 1)));
    const count = Math.max(1, Math.min(60, Math.round(Number(months) || 1)));

    const rows = [];
    let capital = start;

    for (let m = 1; m <= count; m++) {
      const monthStart = capital;
      const exactDaily = monthStart * (pct / 100);
      const dailyProfitDisplay = round2(exactDaily);
      const monthlyProfit = round2(exactDaily * days);
      const monthEnd = addUsd(monthStart, monthlyProfit);

      rows.push({
        month: m,
        startCapital: monthStart,
        dailyProfit: dailyProfitDisplay,
        monthlyProfit,
        endCapital: monthEnd
      });

      capital = monthEnd;
    }

    const finalCapital = rows.length ? rows[rows.length - 1].endCapital : start;
    const totalProfit = addUsd(finalCapital, -start);
    const multiplier = start > 0 ? round2(finalCapital / start) : 0;

    return {
      startCapital: start,
      finalCapital,
      totalProfit,
      multiplier,
      monthlyRatePct: round2(pct * days),
      rows
    };
  }

  // =========================================================================
  // Application State & UI References
  // =========================================================================
  let state = loadState();
  let entryType = 'profit';
  let editEntryType = 'profit';
  let selectedDayISO = null;

  const $ = (id) => document.getElementById(id);

  // =========================================================================
  // Toast Notifications
  // =========================================================================
  function showToast(message, type = 'info') {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s ease';
      setTimeout(() => el.remove(), 220);
    }, 2600);
  }

  // =========================================================================
  // Modal Controls
  // =========================================================================
  function openModal(id) {
    const modal = $(id);
    if (!modal) return;
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }

  function closeModal(id) {
    const modal = $(id);
    if (!modal) return;
    modal.classList.add('hidden');
    const anyOpen = document.querySelector('.modal-backdrop:not(.hidden)');
    if (!anyOpen) {
      document.body.style.overflow = '';
    }
  }

  // =========================================================================
  // Render Tab 1: Thực chiến
  // =========================================================================
  function renderLiveTab() {
    const m = computeCurrentMonthMetrics(state);
    const set = state.settings;

    // Header badges
    $('headerMonthBadge').textContent = m.monthLabel;
    $('headerRuleBadge').textContent = `${set.dailyTargetPct}% / ngày`;

    // 1. Overview card
    $('overviewMonthTitle').textContent = m.monthLabel;
    $('overviewCurrentCapital').textContent = formatUsd(m.currentCapital);
    $('overviewStartCapital').textContent = formatUsd(m.startCapital);

    const totalPnlEl = $('overviewTotalPnl');
    totalPnlEl.textContent = formatSignedUsd(m.totalPnl);
    totalPnlEl.className = 'mini-value tabular ' + (m.totalPnl > 0 ? 'text-profit' : m.totalPnl < 0 ? 'text-loss' : '');

    const growthBadge = $('overviewGrowthBadge');
    growthBadge.textContent = formatPct(m.growthPct, true);
    growthBadge.className = 'pnl-badge ' + (m.growthPct > 0 ? 'profit' : m.growthPct < 0 ? 'loss' : '');

    $('overviewMonthlyTarget').textContent = formatUsd(m.monthlyTargetUsd);
    $('overviewProgressPct').textContent = `${formatNumber(Math.max(0, m.rawProgressPct), 1)}%`;
    $('overviewProgressFill').style.width = `${m.barProgressPct}%`;
    $('overviewProgressTrack').setAttribute('aria-valuenow', String(Math.round(m.barProgressPct)));

    // 2. Discipline Today card
    $('todayDateLabel').textContent = formatDateVN(m.todayISO);
    $('disciplineTarget').textContent = `+${formatUsd(m.dailyTargetUsd)}`;
    $('disciplineTargetPct').textContent = `+${set.dailyTargetPct}% vốn đầu tháng`;
    $('disciplineStopLoss').textContent = `-${formatUsd(m.dailyStopLossUsd)}`;
    $('disciplineStopLossPct').textContent = `-${set.dailyStopLossPct}% vốn đầu tháng`;

    const banner = $('disciplineStatusBanner');
    const icon = $('disciplineStatusIcon');
    const title = $('disciplineStatusTitle');
    const detail = $('disciplineStatusDetail');

    const todayCents = toCents(m.todayPnl);
    const targetCents = toCents(m.dailyTargetUsd);
    const stopCents = toCents(m.dailyStopLossUsd);

    if (m.todayEntries.length > 0 && targetCents > 0 && todayCents >= targetCents) {
      banner.className = 'discipline-status hit-profit';
      icon.textContent = '✓';
      title.textContent = 'Đã đạt chỉ tiêu - Ngưng giao dịch';
      detail.textContent = `Hôm nay: ${formatSignedUsd(m.todayPnl)} (${m.todayEntries.length} lệnh). Bảo toàn lợi nhuận!`;
    } else if (m.todayEntries.length > 0 && stopCents > 0 && todayCents <= -stopCents) {
      banner.className = 'discipline-status hit-loss';
      icon.textContent = '⚠';
      title.textContent = 'Chạm ngưỡng cắt lỗ - Dừng ngay';
      detail.textContent = `Hôm nay: ${formatSignedUsd(m.todayPnl)} (${m.todayEntries.length} lệnh). Nghỉ ngơi bảo vệ vốn!`;
    } else if (m.todayEntries.length > 0) {
      banner.className = 'discipline-status active-day';
      icon.textContent = '◉';
      title.textContent = `Hôm nay đang ${formatSignedUsd(m.todayPnl)}`;
      const remainToTarget = fromCents(Math.max(0, targetCents - todayCents));
      const remainToStop = fromCents(Math.max(0, todayCents + stopCents));
      detail.textContent = `Còn ${formatUsd(remainToTarget)} đạt target • Cách cắt lỗ ${formatUsd(remainToStop)}`;
    } else {
      banner.className = 'discipline-status neutral';
      icon.textContent = '●';
      title.textContent = 'Chưa có giao dịch hôm nay';
      detail.textContent = 'Tuân thủ đúng mốc chốt lãi và cắt lỗ cố định của tháng.';
    }

    // 3. Quick fill button labels
    $('btnQuickTarget').textContent = `Chốt lãi (+${formatUsd(m.dailyTargetUsd)})`;
    $('btnQuickStopLoss').textContent = `Cắt lỗ (-${formatUsd(m.dailyStopLossUsd)})`;

    // 4. Calendar Grid
    renderCalendar(m);

    // 5. Next Month Projection card
    $('nextStartCapital').textContent = formatUsd(m.nextStartCapital);
    $('nextDailyTarget').textContent = `+${formatUsd(m.nextDailyTargetUsd)}`;
    $('nextDailyStopLoss').textContent = `-${formatUsd(m.nextDailyStopLossUsd)}`;
  }

  function renderCalendar(metrics) {
    const grid = $('calendarGrid');
    const year = state.currentMonth.year;
    const month = state.currentMonth.month; // 1..12

    const daysInMonth = new Date(year, month, 0).getDate();
    // Convert JS getDay() (0=Sun..6=Sat) to Mon=0..Sun=6
    const firstDayJs = new Date(year, month - 1, 1).getDay();
    const startOffset = (firstDayJs + 6) % 7;

    let html = '';
    for (let i = 0; i < startOffset; i++) {
      html += '<div class="cal-cell empty" aria-hidden="true"></div>';
    }

    const monthPrefix = `${year}-${pad2(month)}-`;

    for (let day = 1; day <= daysInMonth; day++) {
      const iso = `${monthPrefix}${pad2(day)}`;
      const dayEntries = metrics.byDate[iso] || [];
      const hasEntries = dayEntries.length > 0;
      const net = hasEntries ? sumEntriesUsd(dayEntries) : 0;
      const netCents = toCents(net);

      let statusClass = 'day-none';
      let pnlText = '—';
      if (hasEntries) {
        if (netCents > 0) statusClass = 'day-profit';
        else if (netCents < 0) statusClass = 'day-loss';
        else statusClass = 'day-flat';
        pnlText = formatCompactSignedUsd(net);
      }

      const isToday = iso === metrics.todayISO ? ' today' : '';
      html += `
        <button type="button" class="cal-cell ${statusClass}${isToday}" data-date="${iso}" aria-label="Ngày ${day}/${month}: ${hasEntries ? formatSignedUsd(net) : 'Chưa giao dịch'}">
          <span class="cal-day-num">${day}</span>
          <span class="cal-pnl">${pnlText}</span>
        </button>
      `;
    }

    grid.innerHTML = html;

    // Check if there are any entries whose date is outside this calendar month
    const otherDates = Object.keys(metrics.byDate)
      .filter((d) => !d.startsWith(monthPrefix))
      .sort();

    const otherWrap = $('otherMonthEntriesWrap');
    const otherList = $('otherMonthEntriesList');
    if (otherDates.length > 0) {
      otherWrap.classList.remove('hidden');
      otherList.innerHTML = otherDates
        .map((iso) => {
          const net = sumEntriesUsd(metrics.byDate[iso]);
          const cls = net > 0 ? 'text-profit' : net < 0 ? 'text-loss' : '';
          return `<button type="button" class="chip-btn" data-other-date="${iso}">${formatDateVN(iso)}: <span class="${cls} tabular">${formatSignedUsd(net)}</span></button>`;
        })
        .join('');
    } else {
      otherWrap.classList.add('hidden');
      otherList.innerHTML = '';
    }
  }

  // =========================================================================
  // Day Detail Modal (View / Edit / Delete entries for a specific date)
  // =========================================================================
  function openDayModal(isoDate) {
    selectedDayISO = isoDate;
    $('editEntryForm').classList.add('hidden');
    renderDayModalContent();
    openModal('dayModal');
  }

  function renderDayModalContent() {
    if (!selectedDayISO) return;
    const entries = state.currentMonth.entries.filter((e) => e.date === selectedDayISO);
    const total = sumEntriesUsd(entries);

    $('dayModalTitle').textContent = `Ngày ${formatDateVN(selectedDayISO)}`;
    const totalEl = $('dayModalTotal');
    totalEl.textContent = `Tổng trong ngày: ${formatSignedUsd(total)}`;
    totalEl.className = 'modal-subtitle tabular ' + (total > 0 ? 'text-profit' : total < 0 ? 'text-loss' : 'text-muted');

    const listEl = $('dayEntriesList');
    if (entries.length === 0) {
      listEl.innerHTML = '<div class="empty-state">Chưa có giao dịch nào trong ngày này.</div>';
      return;
    }

    listEl.innerHTML = entries
      .map((item) => {
        const cls = item.amount > 0 ? 'text-profit' : item.amount < 0 ? 'text-loss' : '';
        const noteText = item.note ? escapeHtml(item.note) : 'Không có ghi chú';
        return `
          <div class="entry-row">
            <div class="entry-info">
              <div class="entry-amt ${cls}">${formatSignedUsd(item.amount)}</div>
              <div class="entry-note">${noteText}</div>
            </div>
            <div class="entry-actions">
              <button type="button" class="mini-action-btn" data-edit-id="${item.id}">Sửa</button>
              <button type="button" class="mini-action-btn delete" data-delete-id="${item.id}">Xóa</button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function startEditEntry(entryId) {
    const entry = state.currentMonth.entries.find((e) => e.id === entryId);
    if (!entry) return;

    $('editEntryId').value = entry.id;
    $('editEntryDate').value = entry.date;
    $('editEntryAmount').value = Math.abs(entry.amount).toFixed(2);
    $('editEntryNote').value = entry.note || '';

    setEditEntryType(entry.amount < 0 ? 'loss' : 'profit');
    $('editEntryForm').classList.remove('hidden');
    $('editEntryAmount').focus();
  }

  function setEntryType(type) {
    entryType = type === 'loss' ? 'loss' : 'profit';
    $('btnTypeProfit').classList.toggle('active', entryType === 'profit');
    $('btnTypeLoss').classList.toggle('active', entryType === 'loss');
  }

  function setEditEntryType(type) {
    editEntryType = type === 'loss' ? 'loss' : 'profit';
    $('btnEditProfit').classList.toggle('active', editEntryType === 'profit');
    $('btnEditLoss').classList.toggle('active', editEntryType === 'loss');
  }

  // =========================================================================
  // Render Tab 2: Dự phóng (Compound Projection + Pure SVG Chart)
  // =========================================================================
  function renderProjectionTab() {
    const startVal = parseFloat($('projStartCapital').value);
    const dailyPctVal = parseFloat($('projDailyPct').value);
    const daysVal = parseInt($('projTradingDays').value, 10);
    const monthsVal = parseInt($('projMonths').value, 10);

    const safeStart = Number.isFinite(startVal) && startVal > 0 ? startVal : 0;
    const safePct = Number.isFinite(dailyPctVal) && dailyPctVal >= 0 ? dailyPctVal : 0;
    const safeDays = Number.isFinite(daysVal) && daysVal >= 1 ? Math.min(31, daysVal) : 1;
    const safeMonths = Number.isFinite(monthsVal) && monthsVal >= 1 ? Math.min(60, monthsVal) : 1;

    const proj = computeProjection(safeStart, safePct, safeDays, safeMonths);

    $('projMonthlyRateHint').textContent = `+${formatNumber(proj.monthlyRatePct, 1)}%/tháng`;
    $('projFinalCapital').textContent = formatUsd(proj.finalCapital);
    $('projTotalProfit').textContent = formatSignedUsd(proj.totalProfit);
    $('projMultiplier').textContent = `x${formatNumber(proj.multiplier, 2)}`;

    // Sync active state on quick chips
    document.querySelectorAll('.chip-row[data-target]').forEach((row) => {
      const inputEl = $(row.dataset.target);
      const currentNum = parseFloat(inputEl.value);
      row.querySelectorAll('.chip-btn').forEach((btn) => {
        btn.classList.toggle('active', parseFloat(btn.dataset.val) === currentNum);
      });
    });

    // Render table
    const tbody = $('projTableBody');
    tbody.innerHTML = proj.rows
      .map(
        (r) => `
        <tr>
          <td><strong>T${r.month}</strong></td>
          <td>${formatUsd(r.startCapital)}</td>
          <td class="text-profit">+${formatUsd(r.dailyProfit)}</td>
          <td class="text-profit">+${formatUsd(r.monthlyProfit)}</td>
          <td><strong>${formatUsd(r.endCapital)}</strong></td>
        </tr>
      `
      )
      .join('');

    // Render SVG Chart
    renderProjectionChart(proj);
  }

  function renderProjectionChart(proj) {
    const wrap = $('projChartWrap');
    const pointsData = [
      { label: 'T0', value: proj.startCapital },
      ...proj.rows.map((r) => ({ label: `T${r.month}`, value: r.endCapital }))
    ];

    const W = 400;
    const H = 195;
    const padL = 52;
    const padR = 16;
    const padT = 18;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const maxVal = Math.max(...pointsData.map((p) => p.value), 1);
    const minVal = Math.min(...pointsData.map((p) => p.value), 0);
    const span = maxVal - minVal || 1;

    const coords = pointsData.map((p, idx) => {
      const x = padL + (pointsData.length > 1 ? (idx / (pointsData.length - 1)) * plotW : plotW / 2);
      const y = padT + plotH - ((p.value - minVal) / span) * plotH;
      return { ...p, x: round2(x), y: round2(y) };
    });

    const linePath = coords.map((c, i) => `${i === 0 ? 'M' : 'L'} ${c.x} ${c.y}`).join(' ');
    const areaPath = `${linePath} L ${coords[coords.length - 1].x} ${padT + plotH} L ${coords[0].x} ${padT + plotH} Z`;

    // Horizontal gridlines (4 levels)
    const gridSteps = 3;
    let gridSvg = '';
    for (let i = 0; i <= gridSteps; i++) {
      const ratio = i / gridSteps;
      const y = round2(padT + plotH - ratio * plotH);
      const val = minVal + ratio * span;
      gridSvg += `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#2B3139" stroke-dasharray="3 3" stroke-width="1"/>
        <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#848E9C" font-size="10" font-family="inherit">${formatCompactAxisUsd(val)}</text>
      `;
    }

    // X-axis labels (thin out if many months)
    const maxLabels = 7;
    const step = Math.max(1, Math.ceil(coords.length / maxLabels));
    let xLabelsSvg = '';
    coords.forEach((c, idx) => {
      if (idx === 0 || idx === coords.length - 1 || idx % step === 0) {
        xLabelsSvg += `<text x="${c.x}" y="${H - 8}" text-anchor="middle" fill="#848E9C" font-size="10" font-family="inherit">${c.label}</text>`;
      }
    });

    // Dots (show all when <= 14 points, else start + end)
    let dotsSvg = '';
    coords.forEach((c, idx) => {
      if (coords.length <= 15 || idx === 0 || idx === coords.length - 1) {
        const isLast = idx === coords.length - 1;
        dotsSvg += `<circle cx="${c.x}" cy="${c.y}" r="${isLast ? 4.5 : 3}" fill="${isLast ? '#0ECB81' : '#F0B90B'}" stroke="#181A20" stroke-width="1.5"/>`;
      }
    });

    wrap.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Biểu đồ tăng trưởng vốn từ ${formatUsd(proj.startCapital)} lên ${formatUsd(proj.finalCapital)}">
        <defs>
          <linearGradient id="goldAreaGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#F0B90B" stop-opacity="0.32"/>
            <stop offset="100%" stop-color="#F0B90B" stop-opacity="0.01"/>
          </linearGradient>
        </defs>
        ${gridSvg}
        <path d="${areaPath}" fill="url(#goldAreaGrad)"/>
        <path d="${linePath}" fill="none" stroke="#F0B90B" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
        ${dotsSvg}
        ${xLabelsSvg}
      </svg>
    `;
  }

  // =========================================================================
  // Render Tab 3: Lịch sử & Cài đặt
  // =========================================================================
  function renderHistoryAndSettingsTab() {
    // 1. History list
    const listEl = $('historyList');
    const history = state.history || [];
    $('historyCountPill').textContent = `${history.length} tháng`;

    if (history.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state">
          Chưa có tháng nào được chốt sổ.<br>
          Khi kết thúc tháng, bấm <strong>"Chốt sổ tháng này &amp; Sang tháng mới"</strong> ở tab Thực chiến.
        </div>
      `;
    } else {
      listEl.innerHTML = history
        .map((h) => {
          const pnlCls = h.totalPnl > 0 ? 'text-profit' : h.totalPnl < 0 ? 'text-loss' : '';
          const badgeCls = h.growthPct > 0 ? 'profit' : h.growthPct < 0 ? 'loss' : '';
          return `
            <div class="history-item">
              <div class="history-top">
                <span class="history-name">${escapeHtml(h.label)}</span>
                <span class="pnl-badge ${badgeCls}">${formatPct(h.growthPct, true)}</span>
              </div>
              <div class="history-grid">
                <div class="history-cell">
                  <span>Vốn đầu tháng</span>
                  <strong>${formatUsd(h.startCapital)}</strong>
                </div>
                <div class="history-cell">
                  <span>Vốn cuối tháng</span>
                  <strong class="text-gold">${formatUsd(h.endCapital)}</strong>
                </div>
                <div class="history-cell">
                  <span>Tổng Lãi/Lỗ</span>
                  <strong class="${pnlCls}">${formatSignedUsd(h.totalPnl)}</strong>
                </div>
                <div class="history-cell">
                  <span>Thắng / Thua (Winrate)</span>
                  <strong>
                    <span class="text-profit">${h.winDays}T</span> /
                    <span class="text-loss">${h.lossDays}B</span>
                    (${formatNumber(h.winrate, 1)}%)
                  </strong>
                </div>
              </div>
            </div>
          `;
        })
        .join('');
    }

    // 2. Settings inputs
    $('setStartCapital').value = state.currentMonth.startCapital;
    $('setDailyTargetPct').value = state.settings.dailyTargetPct;
    $('setDailyStopLossPct').value = state.settings.dailyStopLossPct;
    $('setTargetDays').value = state.settings.targetTradingDays;
  }

  function renderAll() {
    renderLiveTab();
    renderProjectionTab();
    renderHistoryAndSettingsTab();
  }

  // =========================================================================
  // Event Handlers
  // =========================================================================
  function bindEvents() {
    // Bottom Navigation Tabs
    document.querySelectorAll('.nav-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const targetId = btn.dataset.tab;
        document.querySelectorAll('.nav-item').forEach((b) => {
          const isActive = b === btn;
          b.classList.toggle('active', isActive);
          b.setAttribute('aria-selected', String(isActive));
        });
        document.querySelectorAll('.tab-panel').forEach((panel) => {
          panel.classList.toggle('active', panel.id === targetId);
        });
        window.scrollTo({ top: 0, behavior: 'instant' });
      });
    });

    // Entry Type Toggle (Profit / Loss)
    $('btnTypeProfit').addEventListener('click', () => setEntryType('profit'));
    $('btnTypeLoss').addEventListener('click', () => setEntryType('loss'));
    $('btnEditProfit').addEventListener('click', () => setEditEntryType('profit'));
    $('btnEditLoss').addEventListener('click', () => setEditEntryType('loss'));

    // Quick Fill Target / Stop Loss buttons
    $('btnQuickTarget').addEventListener('click', () => {
      const m = computeCurrentMonthMetrics(state);
      setEntryType('profit');
      $('entryAmount').value = m.dailyTargetUsd.toFixed(2);
      $('entryAmount').focus();
    });

    $('btnQuickStopLoss').addEventListener('click', () => {
      const m = computeCurrentMonthMetrics(state);
      setEntryType('loss');
      $('entryAmount').value = m.dailyStopLossUsd.toFixed(2);
      $('entryAmount').focus();
    });

    // Add PnL Entry Form Submit
    $('pnlForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const dateVal = $('entryDate').value || getTodayISO();
      const rawAmount = parseFloat($('entryAmount').value);
      const noteVal = $('entryNote').value.trim().slice(0, 100);

      if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
        showToast('Vui lòng nhập số tiền USD hợp lệ (> 0).', 'error');
        $('entryAmount').focus();
        return;
      }

      const signedAmount = entryType === 'loss' ? -round2(rawAmount) : round2(rawAmount);

      state.currentMonth.entries.push({
        id: generateId(),
        date: dateVal,
        amount: signedAmount,
        note: noteVal,
        createdAt: new Date().toISOString()
      });

      saveState(state);
      $('entryAmount').value = '';
      $('entryNote').value = '';
      renderLiveTab();
      showToast(`Đã ghi nhận ${formatSignedUsd(signedAmount)} (${formatDateVN(dateVal)})`, 'success');
    });

    // Calendar Cell Click -> Day Modal
    $('calendarGrid').addEventListener('click', (e) => {
      const cell = e.target.closest('.cal-cell[data-date]');
      if (!cell) return;
      openDayModal(cell.dataset.date);
    });

    $('otherMonthEntriesList').addEventListener('click', (e) => {
      const chip = e.target.closest('[data-other-date]');
      if (!chip) return;
      openDayModal(chip.dataset.otherDate);
    });

    // Day Modal: Edit / Delete buttons
    $('dayEntriesList').addEventListener('click', (e) => {
      const editBtn = e.target.closest('[data-edit-id]');
      if (editBtn) {
        startEditEntry(editBtn.dataset.editId);
        return;
      }

      const delBtn = e.target.closest('[data-delete-id]');
      if (delBtn) {
        const id = delBtn.dataset.deleteId;
        state.currentMonth.entries = state.currentMonth.entries.filter((item) => item.id !== id);
        saveState(state);
        $('editEntryForm').classList.add('hidden');
        renderDayModalContent();
        renderLiveTab();
        showToast('Đã xóa giao dịch.', 'info');
      }
    });

    // Cancel Edit
    $('btnCancelEdit').addEventListener('click', () => {
      $('editEntryForm').classList.add('hidden');
    });

    // Submit Edit Entry
    $('editEntryForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const id = $('editEntryId').value;
      const newDate = $('editEntryDate').value;
      const rawAmount = parseFloat($('editEntryAmount').value);
      const newNote = $('editEntryNote').value.trim().slice(0, 100);

      if (!newDate || !Number.isFinite(rawAmount) || rawAmount <= 0) {
        showToast('Vui lòng nhập ngày và số tiền hợp lệ.', 'error');
        return;
      }

      const idx = state.currentMonth.entries.findIndex((item) => item.id === id);
      if (idx === -1) return;

      const signedAmount = editEntryType === 'loss' ? -round2(rawAmount) : round2(rawAmount);
      state.currentMonth.entries[idx] = {
        ...state.currentMonth.entries[idx],
        date: newDate,
        amount: signedAmount,
        note: newNote
      };

      saveState(state);
      selectedDayISO = newDate;
      $('editEntryForm').classList.add('hidden');
      renderDayModalContent();
      renderLiveTab();
      showToast('Đã cập nhật giao dịch.', 'success');
    });

    // Add new entry for selected day from modal
    $('btnAddForSelectedDay').addEventListener('click', () => {
      if (selectedDayISO) {
        $('entryDate').value = selectedDayISO;
      }
      closeModal('dayModal');
      $('entryAmount').focus();
      $('entryAmount').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    // Close Month Button -> Confirm Modal
    $('btnCloseMonth').addEventListener('click', () => {
      const m = computeCurrentMonthMetrics(state);
      const pnlCls = m.totalPnl > 0 ? 'text-profit' : m.totalPnl < 0 ? 'text-loss' : '';
      $('closeMonthSummary').innerHTML = `
        <div class="summary-row"><span>Tháng chốt sổ</span><strong>${escapeHtml(m.monthLabel)}</strong></div>
        <div class="summary-row"><span>Vốn đầu tháng</span><strong class="tabular">${formatUsd(m.startCapital)}</strong></div>
        <div class="summary-row"><span>Tổng Lãi/Lỗ thực tế</span><strong class="tabular ${pnlCls}">${formatSignedUsd(m.totalPnl)} (${formatPct(m.growthPct, true)})</strong></div>
        <div class="summary-row"><span>Vốn đầu tháng mới</span><strong class="tabular text-gold">${formatUsd(m.nextStartCapital)}</strong></div>
        <div class="summary-row"><span>Mục tiêu ngày tháng mới</span><strong class="tabular text-profit">+${formatUsd(m.nextDailyTargetUsd)}</strong></div>
      `;
      openModal('closeMonthModal');
    });

    // Confirm Close Month
    $('btnConfirmCloseMonth').addEventListener('click', () => {
      const m = computeCurrentMonthMetrics(state);
      const cm = state.currentMonth;

      // Save archived month into history (newest first)
      state.history.unshift({
        id: `month_${Date.now()}`,
        monthIndex: cm.monthIndex,
        label: m.monthLabel,
        year: cm.year,
        month: cm.month,
        startCapital: m.startCapital,
        endCapital: m.nextStartCapital,
        totalPnl: m.totalPnl,
        growthPct: m.growthPct,
        dailyTargetPct: state.settings.dailyTargetPct,
        dailyStopLossPct: state.settings.dailyStopLossPct,
        targetTradingDays: state.settings.targetTradingDays,
        winDays: m.winDays,
        lossDays: m.lossDays,
        flatDays: m.flatDays,
        winrate: m.winrate,
        totalTrades: cm.entries.length,
        closedAt: new Date().toISOString(),
        entries: cm.entries
      });

      // Advance calendar month & set new start capital
      const nextYear = cm.month === 12 ? cm.year + 1 : cm.year;
      const nextCalendarMonth = cm.month === 12 ? 1 : cm.month + 1;

      state.currentMonth = {
        monthIndex: cm.monthIndex + 1,
        year: nextYear,
        month: nextCalendarMonth,
        startCapital: m.nextStartCapital,
        entries: []
      };

      saveState(state);
      closeModal('closeMonthModal');
      renderAll();
      showToast(`Đã chốt sổ! Bắt đầu Tháng ${state.currentMonth.monthIndex} với vốn ${formatUsd(state.currentMonth.startCapital)}.`, 'success');
    });

    // Projection Inputs (real-time)
    ['projStartCapital', 'projDailyPct', 'projTradingDays', 'projMonths'].forEach((id) => {
      $(id).addEventListener('input', renderProjectionTab);
    });

    // Projection Quick Chips
    document.querySelectorAll('.chip-row[data-target]').forEach((row) => {
      row.addEventListener('click', (e) => {
        const chip = e.target.closest('.chip-btn[data-val]');
        if (!chip) return;
        const inputEl = $(row.dataset.target);
        inputEl.value = chip.dataset.val;
        renderProjectionTab();
      });
    });

    // Settings Form Submit
    $('settingsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const startCap = parseFloat($('setStartCapital').value);
      const targetPct = parseFloat($('setDailyTargetPct').value);
      const stopPct = parseFloat($('setDailyStopLossPct').value);
      const targetDays = parseInt($('setTargetDays').value, 10);

      if (!Number.isFinite(startCap) || startCap < 0) {
        showToast('Vốn đầu tháng không hợp lệ.', 'error');
        return;
      }
      if (!Number.isFinite(targetPct) || targetPct <= 0 || targetPct > 100) {
        showToast('% Lãi mục tiêu phải từ 0.1 đến 100.', 'error');
        return;
      }
      if (!Number.isFinite(stopPct) || stopPct <= 0 || stopPct > 100) {
        showToast('% Cắt lỗ phải từ 0.1 đến 100.', 'error');
        return;
      }
      if (!Number.isInteger(targetDays) || targetDays < 1 || targetDays > 31) {
        showToast('Số ngày giao dịch/tháng phải từ 1 đến 31.', 'error');
        return;
      }

      state.currentMonth.startCapital = round2(startCap);
      state.settings.dailyTargetPct = round2(targetPct);
      state.settings.dailyStopLossPct = round2(stopPct);
      state.settings.targetTradingDays = targetDays;

      saveState(state);
      renderAll();
      showToast('Đã lưu cài đặt và cập nhật các mốc kỷ luật.', 'success');
    });

    // Export JSON Backup
    $('btnExportJson').addEventListener('click', () => {
      const payload = {
        app: 'LoiLai',
        version: 1,
        exportedAt: new Date().toISOString(),
        data: state
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `loilai-backup-${getTodayISO()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Đã xuất file sao lưu JSON.', 'success');
    });

    // Import JSON Backup
    $('btnImportJson').addEventListener('click', () => {
      $('importFileInput').value = '';
      $('importFileInput').click();
    });

    $('importFileInput').addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result));
          const rawData = parsed && parsed.data ? parsed.data : parsed;
          if (!rawData || !rawData.currentMonth || !rawData.settings) {
            throw new Error('Invalid format');
          }
          state = sanitizeState(rawData);
          saveState(state);
          renderAll();
          showToast('Đã nhập dữ liệu sao lưu thành công!', 'success');
        } catch (err) {
          console.error('Import error:', err);
          showToast('File JSON không hợp lệ hoặc bị lỗi cấu trúc.', 'error');
        }
      };
      reader.readAsText(file);
    });

    // Reset All Data (2-step confirmation)
    $('btnResetAll').addEventListener('click', () => {
      $('resetStep1').classList.remove('hidden');
      $('resetStep2').classList.add('hidden');
      $('btnResetNext').classList.remove('hidden');
      $('btnResetConfirmFinal').classList.add('hidden');
      $('btnResetConfirmFinal').disabled = true;
      $('resetConfirmInput').value = '';
      openModal('resetModal');
    });

    $('btnResetNext').addEventListener('click', () => {
      $('resetStep1').classList.add('hidden');
      $('resetStep2').classList.remove('hidden');
      $('btnResetNext').classList.add('hidden');
      $('btnResetConfirmFinal').classList.remove('hidden');
      $('resetConfirmInput').focus();
    });

    $('resetConfirmInput').addEventListener('input', (e) => {
      const val = e.target.value.trim().toUpperCase();
      $('btnResetConfirmFinal').disabled = val !== 'XOA';
    });

    $('btnResetConfirmFinal').addEventListener('click', () => {
      if ($('resetConfirmInput').value.trim().toUpperCase() !== 'XOA') return;
      state = createDefaultState();
      saveState(state);
      closeModal('resetModal');
      $('entryDate').value = getTodayISO();
      renderAll();
      showToast('Đã đặt lại toàn bộ dữ liệu về mặc định.', 'info');
    });

    // Close modals via close buttons or backdrop tap
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });

    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeModal(backdrop.id);
      });
    });
  }

  // =========================================================================
  // Service Worker Registration
  // =========================================================================
  function registerServiceWorker() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch((err) => {
          console.warn('ServiceWorker registration failed:', err);
        });
      });
    }
  }

  // =========================================================================
  // Init
  // =========================================================================
  function init() {
    $('entryDate').value = getTodayISO();
    bindEvents();
    renderAll();
    registerServiceWorker();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
