/* ==========================================================================
   LoiLai — Core Application Logic (Vanilla JS, Zero Dependencies)
   - Daily Account Balance Snapshot mode:
     User inputs current total account balance -> app auto-compares with
     previous recorded day (or startCapital) to calculate daily PnL.
   - Exact cent-based arithmetic to prevent IEEE-754 floating-point drift
   - Monthly compounding (fixed daily target & stop-loss from month start capital)
   - LocalStorage persistence + JSON Export/Import + Service Worker registration
   ========================================================================== */

(function () {
  'use strict';

  const STORAGE_KEY = 'loilai_app_state_v1';
  const AUTH_SESSION_KEY = 'loilai_auth_session_v1';
  const SYNC_META_KEY = 'loilai_sync_meta_v1';
  const SUPABASE_URL = 'https://iwhbftoslfrijtqdhdxc.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_Gs9NWgVSg8T5hp1areLEsw_fzVa2_za';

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

  function subUsd(a, b) {
    return fromCents(toCents(a) - toCents(b));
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
    return `bal_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  // =========================================================================
  // Default State, Migration & Persistence
  // =========================================================================
  function createDefaultState() {
    const now = new Date();
    return {
      version: 2,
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
        entries: [] // Each item: { id, date: 'YYYY-MM-DD', balance: number, note: string, updatedAt: ISO }
      },
      history: [],
      updatedAt: null
    };
  }

  function migrateAndSanitizeEntries(rawEntries, startCapital) {
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) return [];

    // Check if entries already use the v2 balance snapshot format
    const hasBalanceFormat = rawEntries.some((e) => e && Number.isFinite(Number(e.balance)));

    if (hasBalanceFormat) {
      // Deduplicate by date (keep latest entry for each date)
      const byDate = new Map();
      for (const e of rawEntries) {
        if (!e || typeof e.date !== 'string' || !Number.isFinite(Number(e.balance))) continue;
        byDate.set(e.date, {
          id: typeof e.id === 'string' && e.id ? e.id : generateId(),
          date: e.date,
          balance: Math.max(0, round2(e.balance)),
          note: typeof e.note === 'string' ? e.note.slice(0, 100) : '',
          updatedAt: e.updatedAt || e.createdAt || new Date().toISOString()
        });
      }
      return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
    }

    // Migrate v1 PnL-delta entries -> daily closing balance snapshots
    const grouped = new Map();
    for (const e of rawEntries) {
      if (!e || typeof e.date !== 'string' || !Number.isFinite(Number(e.amount))) continue;
      if (!grouped.has(e.date)) grouped.set(e.date, []);
      grouped.get(e.date).push(e);
    }

    const sortedDates = Array.from(grouped.keys()).sort();
    let runningBalance = round2(startCapital);
    const snapshots = [];

    for (const date of sortedDates) {
      const items = grouped.get(date);
      const dayCents = items.reduce((acc, item) => acc + toCents(item.amount), 0);
      runningBalance = Math.max(0, addUsd(runningBalance, fromCents(dayCents)));
      const notes = items.map((i) => (i.note || '').trim()).filter(Boolean).join('; ');
      snapshots.push({
        id: items[items.length - 1].id || generateId(),
        date,
        balance: runningBalance,
        note: notes.slice(0, 100),
        updatedAt: items[items.length - 1].createdAt || new Date().toISOString()
      });
    }

    return snapshots;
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

    const startCapNum = Number(cm.startCapital);
    const cleanStartCapital = Number.isFinite(startCapNum) && startCapNum >= 0 ? round2(startCapNum) : 200;

    const cleanCurrentMonth = {
      monthIndex: Number.isInteger(cm.monthIndex) && cm.monthIndex >= 1 ? cm.monthIndex : 1,
      year: Number.isInteger(cm.year) && cm.year >= 2000 && cm.year <= 2100 ? cm.year : fallback.currentMonth.year,
      month: Number.isInteger(cm.month) && cm.month >= 1 && cm.month <= 12 ? cm.month : fallback.currentMonth.month,
      startCapital: cleanStartCapital,
      entries: migrateAndSanitizeEntries(cm.entries, cleanStartCapital)
    };

    const cleanHistory = Array.isArray(raw.history) ? raw.history : [];

    return {
      version: 2,
      settings: cleanSettings,
      currentMonth: cleanCurrentMonth,
      history: cleanHistory,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null
    };
  }

  function loadState() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved) {
        const init = createDefaultState();
        saveState(init, { skipCloud: true });
        return init;
      }
      const clean = sanitizeState(JSON.parse(saved));
      return clean;
    } catch (err) {
      console.error('Failed to load state:', err);
      return createDefaultState();
    }
  }

  function saveState(nextState, options = {}) {
    const skipCloud = Boolean(options.skipCloud);
    if (!skipCloud) {
      nextState.updatedAt = new Date().toISOString();
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextState));
    } catch (err) {
      console.error('Failed to save state:', err);
      showToast('Không thể lưu dữ liệu vào bộ nhớ trình duyệt.', 'error');
    }
    if (!skipCloud && typeof scheduleCloudPush === 'function') {
      scheduleCloudPush();
    }
  }

  // =========================================================================
  // Core Financial Calculations (Daily Balance Comparison + Monthly Compounding)
  // =========================================================================
  function buildBalanceTimeline(startCapital, entries) {
    const sorted = [...(entries || [])].sort((a, b) => a.date.localeCompare(b.date));
    const timeline = [];
    const byDate = {};

    let prevBalance = round2(startCapital);
    let prevLabel = 'Vốn đầu tháng';

    for (const item of sorted) {
      const bal = round2(item.balance);
      const pnl = subUsd(bal, prevBalance);
      const pctVsPrev = prevBalance > 0 ? round2((pnl / prevBalance) * 100) : 0;

      const record = {
        ...item,
        balance: bal,
        prevBalance,
        prevLabel,
        pnl,
        pctVsPrev
      };

      timeline.push(record);
      byDate[item.date] = record;

      prevBalance = bal;
      prevLabel = `Ngày ${formatDateVN(item.date)}`;
    }

    const latestBalance = timeline.length > 0 ? timeline[timeline.length - 1].balance : round2(startCapital);

    return { timeline, byDate, latestBalance };
  }

  function getPreviousReferenceForDate(st, targetDateISO) {
    const sorted = [...(st.currentMonth.entries || [])].sort((a, b) => a.date.localeCompare(b.date));
    let prevBalance = round2(st.currentMonth.startCapital);
    let prevLabel = 'Vốn đầu tháng';

    for (const item of sorted) {
      if (item.date < targetDateISO) {
        prevBalance = round2(item.balance);
        prevLabel = `Ngày ${formatDateVN(item.date)}`;
      } else {
        break;
      }
    }

    const existing = sorted.find((item) => item.date === targetDateISO) || null;
    return { prevBalance, prevLabel, existing };
  }

  function computeCurrentMonthMetrics(st) {
    const cm = st.currentMonth;
    const set = st.settings;

    const startCapital = round2(cm.startCapital);
    const { timeline, byDate, latestBalance } = buildBalanceTimeline(startCapital, cm.entries);

    const currentCapital = latestBalance;
    const totalPnl = subUsd(currentCapital, startCapital);

    // Fixed daily goals for the whole month based on startCapital
    const dailyTargetUsd = round2(startCapital * (set.dailyTargetPct / 100));
    const dailyStopLossUsd = round2(startCapital * (set.dailyStopLossPct / 100));
    const monthlyTargetUsd = round2(dailyTargetUsd * set.targetTradingDays);

    const growthPct = startCapital > 0 ? round2((totalPnl / startCapital) * 100) : 0;
    const rawProgressPct = monthlyTargetUsd > 0 ? round2((totalPnl / monthlyTargetUsd) * 100) : 0;
    const barProgressPct = Math.max(0, Math.min(100, rawProgressPct));

    // Today's auto-calculated PnL from balance snapshot
    const todayISO = getTodayISO();
    const todayRecord = byDate[todayISO] || null;
    const todayPnl = todayRecord ? todayRecord.pnl : 0;
    const todayRef = getPreviousReferenceForDate(st, todayISO);

    // Real-time Next Month Projections based on currentCapital
    const nextStartCapital = round2(currentCapital);
    const nextEffectiveBase = Math.max(0, nextStartCapital);
    const nextDailyTargetUsd = round2(nextEffectiveBase * (set.dailyTargetPct / 100));
    const nextDailyStopLossUsd = round2(nextEffectiveBase * (set.dailyStopLossPct / 100));

    let winDays = 0;
    let lossDays = 0;
    let flatDays = 0;
    for (const rec of timeline) {
      const c = toCents(rec.pnl);
      if (c > 0) winDays++;
      else if (c < 0) lossDays++;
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
      todayRecord,
      todayPnl,
      todayRef,
      nextStartCapital,
      nextDailyTargetUsd,
      nextDailyStopLossUsd,
      timeline,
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
    const totalProfit = subUsd(finalCapital, start);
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
    }, 2800);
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
  // Live Balance Preview inside Entry Form
  // =========================================================================
  function updateBalancePreview() {
    const m = computeCurrentMonthMetrics(state);
    const dateVal = $('entryDate').value || getTodayISO();
    const ref = getPreviousReferenceForDate(state, dateVal);

    const targetBalance = addUsd(ref.prevBalance, m.dailyTargetUsd);
    const stopBalance = Math.max(0, subUsd(ref.prevBalance, m.dailyStopLossUsd));

    $('entryRefHint').textContent = `So với ${ref.prevLabel}: ${formatUsd(ref.prevBalance)}`;
    $('entryBalance').placeholder = targetBalance.toFixed(2);
    $('btnQuickTarget').textContent = `Đạt target (${formatUsd(targetBalance)})`;
    $('btnQuickStopLoss').textContent = `Chạm cắt lỗ (${formatUsd(stopBalance)})`;

    $('btnSubmitPnl').textContent = ref.existing
      ? 'Cập nhật số dư ngày này'
      : 'Lưu số dư & Tự tính lời/lỗ';

    const previewEl = $('balancePreview');
    const labelEl = $('previewLabel');
    const subEl = $('previewSub');
    const diffEl = $('previewDiff');

    const rawText = $('entryBalance').value.trim();
    const entered = parseFloat(rawText);

    if (rawText === '' || !Number.isFinite(entered) || entered < 0) {
      previewEl.className = 'balance-preview neutral';
      labelEl.textContent = `So với ${ref.prevLabel} (${formatUsd(ref.prevBalance)})`;
      subEl.textContent = ref.existing
        ? `Ngày này đang lưu ${formatUsd(ref.existing.balance)} — nhập số mới để cập nhật`
        : 'Nhập tổng số tiền hiện có trong tài khoản để tự tính lời/lỗ';
      diffEl.textContent = '$0.00';
      return;
    }

    const bal = round2(entered);
    const diff = subUsd(bal, ref.prevBalance);
    const diffCents = toCents(diff);
    const pct = ref.prevBalance > 0 ? round2((diff / ref.prevBalance) * 100) : 0;

    if (diffCents > 0) {
      previewEl.className = 'balance-preview profit';
      labelEl.textContent = 'Lời trong ngày (tự tính)';
    } else if (diffCents < 0) {
      previewEl.className = 'balance-preview loss';
      labelEl.textContent = 'Lỗ trong ngày (tự tính)';
    } else {
      previewEl.className = 'balance-preview neutral';
      labelEl.textContent = 'Hòa vốn trong ngày';
    }

    subEl.textContent = `${formatUsd(ref.prevBalance)} → ${formatUsd(bal)} (${formatPct(pct, true)})`;
    diffEl.textContent = formatSignedUsd(diff);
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
    const todayTargetBal = addUsd(m.todayRef.prevBalance, m.dailyTargetUsd);
    const todayStopBal = Math.max(0, subUsd(m.todayRef.prevBalance, m.dailyStopLossUsd));

    $('todayDateLabel').textContent = formatDateVN(m.todayISO);
    $('disciplineTarget').textContent = `+${formatUsd(m.dailyTargetUsd)}`;
    $('disciplineTargetPct').textContent = `Mục tiêu số dư: ${formatUsd(todayTargetBal)}`;
    $('disciplineStopLoss').textContent = `-${formatUsd(m.dailyStopLossUsd)}`;
    $('disciplineStopLossPct').textContent = `Ngưỡng dừng: ${formatUsd(todayStopBal)}`;

    const banner = $('disciplineStatusBanner');
    const icon = $('disciplineStatusIcon');
    const title = $('disciplineStatusTitle');
    const detail = $('disciplineStatusDetail');

    const todayCents = toCents(m.todayPnl);
    const targetCents = toCents(m.dailyTargetUsd);
    const stopCents = toCents(m.dailyStopLossUsd);

    if (m.todayRecord && targetCents > 0 && todayCents >= targetCents) {
      banner.className = 'discipline-status hit-profit';
      icon.textContent = '✓';
      title.textContent = 'Đã đạt chỉ tiêu - Ngưng giao dịch';
      detail.textContent = `Hôm nay: ${formatSignedUsd(m.todayPnl)} (Số dư: ${formatUsd(m.todayRecord.balance)}). Bảo toàn lợi nhuận!`;
    } else if (m.todayRecord && stopCents > 0 && todayCents <= -stopCents) {
      banner.className = 'discipline-status hit-loss';
      icon.textContent = '⚠';
      title.textContent = 'Chạm ngưỡng cắt lỗ - Dừng ngay';
      detail.textContent = `Hôm nay: ${formatSignedUsd(m.todayPnl)} (Số dư: ${formatUsd(m.todayRecord.balance)}). Nghỉ ngơi bảo vệ vốn!`;
    } else if (m.todayRecord) {
      banner.className = 'discipline-status active-day';
      icon.textContent = '◉';
      title.textContent = `Hôm nay đang ${formatSignedUsd(m.todayPnl)} (Số dư: ${formatUsd(m.todayRecord.balance)})`;
      const remainToTarget = fromCents(Math.max(0, targetCents - todayCents));
      const remainToStop = fromCents(Math.max(0, todayCents + stopCents));
      detail.textContent = `Còn ${formatUsd(remainToTarget)} đạt target • Cách cắt lỗ ${formatUsd(remainToStop)}`;
    } else {
      banner.className = 'discipline-status neutral';
      icon.textContent = '●';
      title.textContent = 'Chưa cập nhật số dư hôm nay';
      detail.textContent = `Mốc so sánh hiện tại: ${formatUsd(m.todayRef.prevBalance)} (${m.todayRef.prevLabel}).`;
    }

    // 3. Update current account balance strip & live form preview
    $('entryCurrentBalance').textContent = formatUsd(m.currentCapital);
    updateBalancePreview();

    // 4. Calendar Grid & Daily Breakdown List
    renderCalendar(m);
    renderDailyLog(m);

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
    const firstDayJs = new Date(year, month - 1, 1).getDay();
    const startOffset = (firstDayJs + 6) % 7;

    let html = '';
    for (let i = 0; i < startOffset; i++) {
      html += '<div class="cal-cell empty" aria-hidden="true"></div>';
    }

    const monthPrefix = `${year}-${pad2(month)}-`;

    for (let day = 1; day <= daysInMonth; day++) {
      const iso = `${monthPrefix}${pad2(day)}`;
      const record = metrics.byDate[iso] || null;

      let statusClass = 'day-none';
      let pnlText = '—';
      if (record) {
        const netCents = toCents(record.pnl);
        if (netCents > 0) statusClass = 'day-profit';
        else if (netCents < 0) statusClass = 'day-loss';
        else statusClass = 'day-flat';
        pnlText = formatCompactSignedUsd(record.pnl);
      }

      const isToday = iso === metrics.todayISO ? ' today' : '';
      html += `
        <button type="button" class="cal-cell ${statusClass}${isToday}" data-date="${iso}" aria-label="Ngày ${day}/${month}: ${record ? `${formatSignedUsd(record.pnl)}, số dư ${formatUsd(record.balance)}` : 'Chưa cập nhật'}">
          <span class="cal-day-num">${day}</span>
          <span class="cal-pnl">${pnlText}</span>
        </button>
      `;
    }

    grid.innerHTML = html;

    // Entries outside this calendar month
    const otherDates = Object.keys(metrics.byDate)
      .filter((d) => !d.startsWith(monthPrefix))
      .sort();

    const otherWrap = $('otherMonthEntriesWrap');
    const otherList = $('otherMonthEntriesList');
    if (otherDates.length > 0) {
      otherWrap.classList.remove('hidden');
      otherList.innerHTML = otherDates
        .map((iso) => {
          const rec = metrics.byDate[iso];
          const cls = rec.pnl > 0 ? 'text-profit' : rec.pnl < 0 ? 'text-loss' : '';
          return `<button type="button" class="chip-btn" data-other-date="${iso}">${formatDateVN(iso)}: <span class="${cls} tabular">${formatSignedUsd(rec.pnl)}</span></button>`;
        })
        .join('');
    } else {
      otherWrap.classList.add('hidden');
      otherList.innerHTML = '';
    }
  }

  function renderDailyLog(metrics) {
    const countEl = $('dailyLogCount');
    const listEl = $('dailyLogList');
    const records = [...(metrics.timeline || [])].reverse(); // newest first

    countEl.textContent = `${records.length} ngày`;

    if (records.length === 0) {
      listEl.innerHTML = `
        <div class="empty-state">
          Chưa có ngày nào được ghi nhận trong tháng này.<br>
          Nhập <strong>Tổng tiền hiện có (USD)</strong> ở trên để bắt đầu thống kê từng ngày.
        </div>
      `;
      return;
    }

    listEl.innerHTML = records
      .map((rec) => {
        const pnlCents = toCents(rec.pnl);
        const rowCls = pnlCents > 0 ? 'is-profit' : pnlCents < 0 ? 'is-loss' : '';
        const pnlCls = pnlCents > 0 ? 'text-profit' : pnlCents < 0 ? 'text-loss' : 'text-muted';
        const notePart = rec.note ? ` • ${escapeHtml(rec.note)}` : '';
        return `
          <button type="button" class="daily-log-row ${rowCls}" data-log-date="${rec.date}">
            <div class="daily-log-left">
              <span class="daily-log-date">${formatDateVN(rec.date)}</span>
              <span class="daily-log-meta tabular">Số dư: ${formatUsd(rec.prevBalance)} → <strong>${formatUsd(rec.balance)}</strong>${notePart}</span>
            </div>
            <div class="daily-log-right">
              <span class="daily-log-pnl tabular ${pnlCls}">${formatSignedUsd(rec.pnl)}</span>
              <span class="daily-log-pct tabular">${formatPct(rec.pctVsPrev, true)}</span>
            </div>
          </button>
        `;
      })
      .join('');
  }

  // =========================================================================
  // Day Detail Modal (View / Edit / Delete balance snapshot for a specific date)
  // =========================================================================
  function openDayModal(isoDate) {
    selectedDayISO = isoDate;
    $('editEntryForm').classList.add('hidden');
    renderDayModalContent();
    openModal('dayModal');
  }

  function renderDayModalContent() {
    if (!selectedDayISO) return;
    const m = computeCurrentMonthMetrics(state);
    const record = m.byDate[selectedDayISO] || null;

    $('dayModalTitle').textContent = `Ngày ${formatDateVN(selectedDayISO)}`;
    const totalEl = $('dayModalTotal');
    const listEl = $('dayEntriesList');

    if (!record) {
      const ref = getPreviousReferenceForDate(state, selectedDayISO);
      totalEl.textContent = 'Chưa cập nhật số dư';
      totalEl.className = 'modal-subtitle text-muted';
      listEl.innerHTML = `
        <div class="empty-state">
          Chưa có số dư nào được lưu cho ngày này.<br>
          Mốc so sánh gần nhất: <strong>${formatUsd(ref.prevBalance)}</strong> (${escapeHtml(ref.prevLabel)}).
        </div>
      `;
      $('btnAddForSelectedDay').textContent = '+ Nhập số dư cho ngày này';
      return;
    }

    const pnlCls = record.pnl > 0 ? 'text-profit' : record.pnl < 0 ? 'text-loss' : 'text-muted';
    totalEl.textContent = `Lãi/Lỗ trong ngày: ${formatSignedUsd(record.pnl)} (${formatPct(record.pctVsPrev, true)})`;
    totalEl.className = `modal-subtitle tabular ${pnlCls}`;

    const noteText = record.note ? escapeHtml(record.note) : 'Không có ghi chú';
    listEl.innerHTML = `
      <div class="day-snapshot-card">
        <div class="snapshot-metrics">
          <div class="snapshot-box">
            <span>Số dư cuối ngày</span>
            <strong class="text-gold tabular">${formatUsd(record.balance)}</strong>
          </div>
          <div class="snapshot-box">
            <span>So với ${escapeHtml(record.prevLabel)}</span>
            <strong class="tabular">${formatUsd(record.prevBalance)}</strong>
          </div>
        </div>
        <div class="snapshot-footer">
          <div class="entry-note">${noteText}</div>
          <div class="entry-actions">
            <button type="button" class="mini-action-btn" data-edit-id="${record.id}">Sửa</button>
            <button type="button" class="mini-action-btn delete" data-delete-id="${record.id}">Xóa</button>
          </div>
        </div>
      </div>
    `;
    $('btnAddForSelectedDay').textContent = 'Cập nhật lại số dư ngày này';
  }

  function startEditEntry(entryId) {
    const entry = state.currentMonth.entries.find((e) => e.id === entryId);
    if (!entry) return;

    $('editEntryId').value = entry.id;
    $('editEntryDate').value = entry.date;
    $('editEntryBalance').value = entry.balance.toFixed(2);
    $('editEntryNote').value = entry.note || '';

    $('editEntryForm').classList.remove('hidden');
    $('editEntryBalance').focus();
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

    document.querySelectorAll('.chip-row[data-target]').forEach((row) => {
      const inputEl = $(row.dataset.target);
      const currentNum = parseFloat(inputEl.value);
      row.querySelectorAll('.chip-btn').forEach((btn) => {
        btn.classList.toggle('active', parseFloat(btn.dataset.val) === currentNum);
      });
    });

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

    const maxLabels = 7;
    const step = Math.max(1, Math.ceil(coords.length / maxLabels));
    let xLabelsSvg = '';
    coords.forEach((c, idx) => {
      if (idx === 0 || idx === coords.length - 1 || idx % step === 0) {
        xLabelsSvg += `<text x="${c.x}" y="${H - 8}" text-anchor="middle" fill="#848E9C" font-size="10" font-family="inherit">${c.label}</text>`;
      }
    });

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

    $('setStartCapital').value = state.currentMonth.startCapital;
    $('setDailyTargetPct').value = state.settings.dailyTargetPct;
    $('setDailyStopLossPct').value = state.settings.dailyStopLossPct;
    $('setTargetDays').value = state.settings.targetTradingDays;
  }

  function renderAll() {
    renderLiveTab();
    renderProjectionTab();
    renderHistoryAndSettingsTab();
    renderCloudUI();
  }

  // =========================================================================
  // Supabase Auth & Real-Time Cross-Device Cloud Sync (Zero-Dependency REST)
  // =========================================================================
  let authSession = loadAuthSession();
  let syncMeta = loadSyncMeta();
  let cloudUiStatus = authSession ? 'synced' : 'logged_out'; // 'logged_out' | 'syncing' | 'synced' | 'pending'
  let authMode = 'login'; // 'login' | 'signup'
  let isSyncingCloud = false;
  let pushDebounceTimer = null;

  function loadAuthSession() {
    try {
      const raw = localStorage.getItem(AUTH_SESSION_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.access_token && parsed.user && parsed.user.id) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  function saveAuthSession(session) {
    authSession = session;
    try {
      if (session) {
        localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(session));
      } else {
        localStorage.removeItem(AUTH_SESSION_KEY);
      }
    } catch (err) {
      console.error('Failed to persist auth session:', err);
    }
  }

  function loadSyncMeta() {
    try {
      const raw = localStorage.getItem(SYNC_META_KEY);
      if (!raw) return { lastSyncedAt: null, lastSyncedUserId: null, pendingPush: false };
      const parsed = JSON.parse(raw);
      return {
        lastSyncedAt: parsed.lastSyncedAt || null,
        lastSyncedUserId: parsed.lastSyncedUserId || null,
        pendingPush: Boolean(parsed.pendingPush)
      };
    } catch {
      return { lastSyncedAt: null, lastSyncedUserId: null, pendingPush: false };
    }
  }

  function saveSyncMeta(nextMeta) {
    syncMeta = { ...syncMeta, ...nextMeta };
    try {
      localStorage.setItem(SYNC_META_KEY, JSON.stringify(syncMeta));
    } catch (err) {
      console.error('Failed to persist sync meta:', err);
    }
  }

  function hasMeaningfulData(st) {
    if (!st || !st.currentMonth || !st.settings) return false;
    return (
      (Array.isArray(st.currentMonth.entries) && st.currentMonth.entries.length > 0) ||
      (Array.isArray(st.history) && st.history.length > 0) ||
      round2(st.currentMonth.startCapital) !== 200 ||
      round2(st.settings.dailyTargetPct) !== 2 ||
      round2(st.settings.dailyStopLossPct) !== 2 ||
      st.settings.targetTradingDays !== 30
    );
  }

  function formatSyncTimeVN(isoStr) {
    if (!isoStr) return 'Chưa đồng bộ';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return 'Đã đồng bộ';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())} • ${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
  }

  function setCloudStatus(nextStatus) {
    cloudUiStatus = nextStatus;
    renderCloudUI();
  }

  function renderCloudUI() {
    const headerBtn = $('btnHeaderCloud');
    const headerText = $('headerCloudText');
    const settingsBadge = $('settingsCloudBadge');
    const settingsGuest = $('settingsCloudGuest');
    const settingsAuthed = $('settingsCloudAuthed');
    const authGuest = $('authGuestView');
    const authAuthed = $('authAuthedView');

    if (!headerBtn) return;

    if (!authSession) {
      headerBtn.className = 'pill-cloud offline';
      headerText.textContent = 'Đăng nhập';
      settingsBadge.className = 'cloud-status-tag';
      settingsBadge.textContent = 'Chưa đăng nhập';
      settingsGuest.classList.remove('hidden');
      settingsAuthed.classList.add('hidden');
      authGuest.classList.remove('hidden');
      authAuthed.classList.add('hidden');
      return;
    }

    const email = authSession.user.email || 'Tài khoản';
    const syncTimeText = syncMeta.lastSyncedAt
      ? `Đồng bộ gần nhất: ${formatSyncTimeVN(syncMeta.lastSyncedAt)}`
      : 'Đang chờ đồng bộ...';

    settingsGuest.classList.add('hidden');
    settingsAuthed.classList.remove('hidden');
    authGuest.classList.add('hidden');
    authAuthed.classList.remove('hidden');

    $('settingsCloudEmail').textContent = email;
    $('modalCloudEmail').textContent = email;

    if (cloudUiStatus === 'syncing') {
      headerBtn.className = 'pill-cloud syncing';
      headerText.textContent = 'Đang lưu...';
      settingsBadge.className = 'cloud-status-tag syncing';
      settingsBadge.textContent = 'Đang đồng bộ...';
      $('settingsCloudSyncTime').textContent = 'Đang kết nối máy chủ đám mây...';
      $('modalCloudSyncMeta').textContent = 'Đang đồng bộ dữ liệu...';
    } else if (cloudUiStatus === 'pending') {
      headerBtn.className = 'pill-cloud pending';
      headerText.textContent = 'Chờ mạng';
      settingsBadge.className = 'cloud-status-tag pending';
      settingsBadge.textContent = 'Chờ mạng';
      $('settingsCloudSyncTime').textContent = 'Đã lưu trên máy • Sẽ tự đồng bộ khi có mạng';
      $('modalCloudSyncMeta').textContent = 'Có thay đổi chưa đẩy lên mây (đang chờ mạng)';
    } else {
      headerBtn.className = 'pill-cloud synced';
      headerText.textContent = 'Đã đồng bộ';
      settingsBadge.className = 'cloud-status-tag synced';
      settingsBadge.textContent = 'Đã đồng bộ';
      $('settingsCloudSyncTime').textContent = syncTimeText;
      $('modalCloudSyncMeta').textContent = syncTimeText;
    }
  }

  function showAuthAlert(message, type = 'error') {
    const el = $('authAlert');
    if (!el) return;
    if (!message) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = message;
    el.className = `auth-alert ${type}`;
  }

  function setAuthMode(mode) {
    authMode = mode === 'signup' ? 'signup' : 'login';
    $('btnAuthTabLogin').classList.toggle('active', authMode === 'login');
    $('btnAuthTabSignup').classList.toggle('active', authMode === 'signup');
    $('btnAuthSubmit').textContent = authMode === 'signup' ? 'Tạo tài khoản mới' : 'Đăng nhập';
    $('authPassword').setAttribute('autocomplete', authMode === 'signup' ? 'new-password' : 'current-password');
    showAuthAlert('');
  }

  function translateSupabaseAuthError(errMsg) {
    const lower = String(errMsg || '').toLowerCase();
    if (lower.includes('invalid login credentials')) return 'Sai email hoặc mật khẩu. Vui lòng kiểm tra lại.';
    if (lower.includes('email not confirmed')) return 'Email chưa được xác nhận. Hãy mở hộp thư (và mục Spam), bấm link xác nhận từ Supabase rồi đăng nhập lại.';
    if (lower.includes('user already registered')) return 'Email này đã được đăng ký. Hãy chuyển sang mục Đăng nhập.';
    if (lower.includes('password should be at least')) return 'Mật khẩu phải có ít nhất 6 ký tự.';
    if (lower.includes('unable to validate email') || lower.includes('invalid email')) return 'Địa chỉ email không hợp lệ.';
    if (lower.includes('rate limit') || lower.includes('too many requests')) return 'Bạn thao tác quá nhanh, vui lòng đợi vài phút rồi thử lại.';
    return errMsg || 'Không thể kết nối máy chủ. Vui lòng kiểm tra kết nối mạng.';
  }

  async function supabaseAuthRequest(path, body, accessToken) {
    const headers = {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      'Content-Type': 'application/json'
    };
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    const res = await fetch(`${SUPABASE_URL}/auth/v1${path}`, {
      method: 'POST',
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = {};
    }
    if (!res.ok) {
      const msg = json.msg || json.error_description || json.message || json.error || `HTTP ${res.status}`;
      const error = new Error(msg);
      error.status = res.status;
      throw error;
    }
    return json;
  }

  function normalizeSessionPayload(data) {
    if (!data || !data.access_token || !data.user) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = data.expires_at || (data.expires_in ? nowSec + Number(data.expires_in) : nowSec + 3600);
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: expiresAt,
      user: {
        id: data.user.id,
        email: data.user.email
      }
    };
  }

  async function ensureFreshSession() {
    if (!authSession) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (authSession.expires_at && nowSec < authSession.expires_at - 60) {
      return authSession;
    }
    if (!authSession.refresh_token) return authSession;

    try {
      const refreshed = await supabaseAuthRequest('/token?grant_type=refresh_token', {
        refresh_token: authSession.refresh_token
      });
      const next = normalizeSessionPayload(refreshed);
      if (next) {
        saveAuthSession(next);
        return next;
      }
      return authSession;
    } catch (err) {
      if (err && (err.status === 400 || err.status === 401)) {
        saveAuthSession(null);
        setCloudStatus('logged_out');
        showToast('Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.', 'error');
        return null;
      }
      throw err;
    }
  }

  async function fetchCloudState(session) {
    const url = `${SUPABASE_URL}/rest/v1/loilai_user_states?user_id=eq.${encodeURIComponent(session.user.id)}&select=state,updated_at`;
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${session.access_token}`,
        Accept: 'application/json'
      }
    });
    if (!res.ok) {
      const err = new Error(`Cloud fetch failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }

  async function upsertCloudState(session, stateObj) {
    const url = `${SUPABASE_URL}/rest/v1/loilai_user_states?on_conflict=user_id`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${session.access_token}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=representation'
      },
      body: JSON.stringify({
        user_id: session.user.id,
        state: stateObj
      })
    });
    if (!res.ok) {
      const err = new Error(`Cloud save failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const rows = await res.json();
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }

  function scheduleCloudPush() {
    if (!authSession) return;
    saveSyncMeta({
      pendingPush: true,
      lastSyncedUserId: authSession.user.id
    });
    if (pushDebounceTimer) clearTimeout(pushDebounceTimer);
    pushDebounceTimer = setTimeout(() => {
      pushCurrentStateToCloud();
    }, 450);
  }

  async function pushCurrentStateToCloud() {
    if (!authSession) return;
    if (!navigator.onLine) {
      setCloudStatus('pending');
      return;
    }
    try {
      setCloudStatus('syncing');
      const session = await ensureFreshSession();
      if (!session) return;
      const savedRow = await upsertCloudState(session, state);
      const serverTs = (savedRow && savedRow.updated_at) || new Date().toISOString();
      state.updatedAt = serverTs;
      saveState(state, { skipCloud: true });
      saveSyncMeta({
        lastSyncedAt: serverTs,
        lastSyncedUserId: session.user.id,
        pendingPush: false
      });
      setCloudStatus('synced');
    } catch (err) {
      console.warn('Cloud push deferred:', err);
      setCloudStatus('pending');
    }
  }

  async function syncWithCloud({ onLogin = false, silent = false } = {}) {
    if (!authSession || isSyncingCloud) return;
    if (!navigator.onLine) {
      setCloudStatus(syncMeta.pendingPush ? 'pending' : 'synced');
      if (!silent) showToast('Thiết bị đang ngoại tuyến. Sẽ tự đồng bộ khi có mạng.', 'info');
      return;
    }

    isSyncingCloud = true;
    setCloudStatus('syncing');

    try {
      const session = await ensureFreshSession();
      if (!session) return;

      const remote = await fetchCloudState(session);
      const isSameUser = syncMeta.lastSyncedUserId === session.user.id;

      if (!remote || !remote.state || !remote.state.currentMonth) {
        // Brand new cloud account -> upload current local state so nothing is lost
        const savedRow = await upsertCloudState(session, state);
        const serverTs = (savedRow && savedRow.updated_at) || new Date().toISOString();
        state.updatedAt = serverTs;
        saveState(state, { skipCloud: true });
        saveSyncMeta({
          lastSyncedAt: serverTs,
          lastSyncedUserId: session.user.id,
          pendingPush: false
        });
        setCloudStatus('synced');
        if (!silent) showToast('Đã sao lưu dữ liệu hiện có lên đám mây!', 'success');
        return;
      }

      const remoteState = sanitizeState(remote.state);
      const remoteTs = remote.updated_at || remoteState.updatedAt || new Date().toISOString();
      const remoteMs = Date.parse(remoteTs) || 0;
      const localMs = Date.parse(state.updatedAt || '') || 0;

      const shouldPushLocal =
        (syncMeta.pendingPush && isSameUser) ||
        (onLogin && hasMeaningfulData(state) && !hasMeaningfulData(remoteState)) ||
        (!onLogin && isSameUser && localMs > remoteMs + 1000);

      if (shouldPushLocal) {
        const savedRow = await upsertCloudState(session, state);
        const serverTs = (savedRow && savedRow.updated_at) || new Date().toISOString();
        state.updatedAt = serverTs;
        saveState(state, { skipCloud: true });
        saveSyncMeta({
          lastSyncedAt: serverTs,
          lastSyncedUserId: session.user.id,
          pendingPush: false
        });
        setCloudStatus('synced');
        if (!silent) showToast('Đã đồng bộ thay đổi lên đám mây.', 'success');
      } else {
        // Pull cloud state onto this device
        remoteState.updatedAt = remoteTs;
        state = remoteState;
        saveState(state, { skipCloud: true });
        saveSyncMeta({
          lastSyncedAt: new Date().toISOString(),
          lastSyncedUserId: session.user.id,
          pendingPush: false
        });
        setCloudStatus('synced');
        renderAll();
        if (!silent) showToast('Đã tải dữ liệu mới nhất từ đám mây!', 'success');
      }
    } catch (err) {
      console.warn('Cloud sync failed:', err);
      setCloudStatus(syncMeta.pendingPush ? 'pending' : 'synced');
      if (!silent) showToast('Không thể đồng bộ lúc này, vui lòng thử lại sau.', 'error');
    } finally {
      isSyncingCloud = false;
    }
  }

  async function handleAuthSubmit(e) {
    e.preventDefault();
    const email = $('authEmail').value.trim();
    const password = $('authPassword').value;
    const submitBtn = $('btnAuthSubmit');

    if (!email || !email.includes('@')) {
      showAuthAlert('Vui lòng nhập địa chỉ email hợp lệ.', 'error');
      return;
    }
    if (!password || password.length < 6) {
      showAuthAlert('Mật khẩu cần tối thiểu 6 ký tự.', 'error');
      return;
    }

    showAuthAlert('');
    submitBtn.disabled = true;
    const prevLabel = submitBtn.textContent;
    submitBtn.textContent = authMode === 'signup' ? 'Đang tạo tài khoản...' : 'Đang đăng nhập...';

    try {
      if (authMode === 'signup') {
        const data = await supabaseAuthRequest('/signup', { email, password });
        const session = normalizeSessionPayload(data);
        if (session) {
          saveAuthSession(session);
          $('authPassword').value = '';
          closeModal('authModal');
          await syncWithCloud({ onLogin: true, silent: false });
        } else if (data && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
          showAuthAlert('Email này đã được đăng ký. Hãy chuyển sang mục Đăng nhập.', 'error');
        } else {
          setAuthMode('login');
          showAuthAlert(
            'Đăng ký thành công! Hãy mở email (kiểm tra cả mục Spam) bấm link xác nhận từ Supabase, rồi bấm Đăng nhập bên dưới.',
            'success'
          );
        }
      } else {
        const data = await supabaseAuthRequest('/token?grant_type=password', { email, password });
        const session = normalizeSessionPayload(data);
        if (!session) throw new Error('Không nhận được phiên đăng nhập.');
        saveAuthSession(session);
        $('authPassword').value = '';
        closeModal('authModal');
        await syncWithCloud({ onLogin: true, silent: false });
      }
    } catch (err) {
      showAuthAlert(translateSupabaseAuthError(err.message), 'error');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = authMode === 'signup' ? 'Tạo tài khoản mới' : 'Đăng nhập';
    }
  }

  async function handleLogout() {
    if (syncMeta.pendingPush && navigator.onLine) {
      await pushCurrentStateToCloud();
    }
    if (authSession && authSession.access_token) {
      try {
        await supabaseAuthRequest('/logout', null, authSession.access_token);
      } catch {
        // Best-effort remote logout
      }
    }
    saveAuthSession(null);
    saveSyncMeta({ pendingPush: false, lastSyncedUserId: null });
    setCloudStatus('logged_out');
    closeModal('authModal');
    showToast('Đã đăng xuất. Dữ liệu của bạn vẫn an toàn trên đám mây.', 'info');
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

    // Real-time balance comparison preview on input / date change
    $('entryBalance').addEventListener('input', updateBalancePreview);
    $('entryDate').addEventListener('change', updateBalancePreview);

    // Quick Fill Target / Stop Loss balances
    $('btnQuickTarget').addEventListener('click', () => {
      const m = computeCurrentMonthMetrics(state);
      const dateVal = $('entryDate').value || getTodayISO();
      const ref = getPreviousReferenceForDate(state, dateVal);
      const targetBalance = addUsd(ref.prevBalance, m.dailyTargetUsd);
      $('entryBalance').value = targetBalance.toFixed(2);
      updateBalancePreview();
      $('entryBalance').focus();
    });

    $('btnQuickStopLoss').addEventListener('click', () => {
      const m = computeCurrentMonthMetrics(state);
      const dateVal = $('entryDate').value || getTodayISO();
      const ref = getPreviousReferenceForDate(state, dateVal);
      const stopBalance = Math.max(0, subUsd(ref.prevBalance, m.dailyStopLossUsd));
      $('entryBalance').value = stopBalance.toFixed(2);
      updateBalancePreview();
      $('entryBalance').focus();
    });

    // Save Daily Balance Snapshot Form Submit
    $('pnlForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const dateVal = $('entryDate').value || getTodayISO();
      const rawBal = parseFloat($('entryBalance').value);
      const noteVal = $('entryNote').value.trim().slice(0, 100);

      if (!Number.isFinite(rawBal) || rawBal < 0) {
        showToast('Vui lòng nhập tổng số dư tài khoản hợp lệ (>= 0).', 'error');
        $('entryBalance').focus();
        return;
      }

      const newBalance = round2(rawBal);
      const ref = getPreviousReferenceForDate(state, dateVal);
      const autoPnl = subUsd(newBalance, ref.prevBalance);

      const existingIdx = state.currentMonth.entries.findIndex((item) => item.date === dateVal);
      if (existingIdx !== -1) {
        state.currentMonth.entries[existingIdx] = {
          ...state.currentMonth.entries[existingIdx],
          balance: newBalance,
          note: noteVal || state.currentMonth.entries[existingIdx].note,
          updatedAt: new Date().toISOString()
        };
      } else {
        state.currentMonth.entries.push({
          id: generateId(),
          date: dateVal,
          balance: newBalance,
          note: noteVal,
          updatedAt: new Date().toISOString()
        });
      }

      state.currentMonth.entries.sort((a, b) => a.date.localeCompare(b.date));
      saveState(state);
      $('entryBalance').value = '';
      $('entryNote').value = '';
      renderLiveTab();

      const actionWord = existingIdx !== -1 ? 'Cập nhật' : 'Đã lưu';
      showToast(`${actionWord} số dư ${formatUsd(newBalance)} (${formatSignedUsd(autoPnl)} so với mốc trước)`, autoPnl >= 0 ? 'success' : 'info');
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

    // Daily Log Row Click -> Day Modal
    $('dailyLogList').addEventListener('click', (e) => {
      const row = e.target.closest('.daily-log-row[data-log-date]');
      if (!row) return;
      openDayModal(row.dataset.logDate);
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
        showToast('Đã xóa bản ghi số dư ngày này.', 'info');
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
      const rawBal = parseFloat($('editEntryBalance').value);
      const newNote = $('editEntryNote').value.trim().slice(0, 100);

      if (!newDate || !Number.isFinite(rawBal) || rawBal < 0) {
        showToast('Vui lòng nhập ngày và số dư hợp lệ (>= 0).', 'error');
        return;
      }

      const newBalance = round2(rawBal);
      // Remove edited item and any existing item on target date to avoid duplicates
      state.currentMonth.entries = state.currentMonth.entries.filter(
        (item) => item.id !== id && item.date !== newDate
      );
      state.currentMonth.entries.push({
        id,
        date: newDate,
        balance: newBalance,
        note: newNote,
        updatedAt: new Date().toISOString()
      });
      state.currentMonth.entries.sort((a, b) => a.date.localeCompare(b.date));

      saveState(state);
      selectedDayISO = newDate;
      $('editEntryForm').classList.add('hidden');
      renderDayModalContent();
      renderLiveTab();
      showToast('Đã cập nhật số dư và tự tính lại lời/lỗ.', 'success');
    });

    // Focus balance form for selected day from modal
    $('btnAddForSelectedDay').addEventListener('click', () => {
      if (selectedDayISO) {
        $('entryDate').value = selectedDayISO;
        const existing = state.currentMonth.entries.find((e) => e.date === selectedDayISO);
        $('entryBalance').value = existing ? existing.balance.toFixed(2) : '';
        updateBalancePreview();
      }
      closeModal('dayModal');
      $('entryBalance').focus();
      $('entryBalance').scrollIntoView({ behavior: 'smooth', block: 'center' });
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
        entries: m.timeline
      });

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
        version: 2,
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
      $('entryBalance').value = '';
      renderAll();
      showToast('Đã đặt lại toàn bộ dữ liệu về mặc định.', 'info');
    });

    // Cloud Auth & Sync Events
    $('btnHeaderCloud').addEventListener('click', () => {
      showAuthAlert('');
      renderCloudUI();
      openModal('authModal');
    });

    $('btnOpenAuthFromSettings').addEventListener('click', () => {
      showAuthAlert('');
      setAuthMode('login');
      renderCloudUI();
      openModal('authModal');
    });

    $('btnAuthTabLogin').addEventListener('click', () => setAuthMode('login'));
    $('btnAuthTabSignup').addEventListener('click', () => setAuthMode('signup'));
    $('authForm').addEventListener('submit', handleAuthSubmit);

    $('btnSyncNowSettings').addEventListener('click', () => syncWithCloud({ silent: false }));
    $('btnSyncNowModal').addEventListener('click', () => syncWithCloud({ silent: false }));
    $('btnLogoutSettings').addEventListener('click', handleLogout);
    $('btnLogoutModal').addEventListener('click', handleLogout);

    // Auto-sync when app returns to foreground or comes back online
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && authSession) {
        syncWithCloud({ silent: true });
      }
    });

    window.addEventListener('online', () => {
      if (authSession) {
        syncWithCloud({ silent: true });
      }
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
    if (authSession) {
      syncWithCloud({ silent: true });
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
