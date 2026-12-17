(() => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const currentYear = new Date().getFullYear();
  try { localStorage.removeItem('illyricom-leave-v1'); localStorage.removeItem('illyricom-leave-v2'); } catch {}
  let state = { users: [], requests: [], leaveBalances: [], audit: [] };
  let currentUser = null;
  let currentUserId = '';
  let page = 'dashboard';
  const pageHistory = [];
  let requestFilter = 'all';
  let historyYear = 'all';
  let calendarMonth = new Date().getMonth();
  let calendarYear = currentYear;
  let decisionRequestId = null;
  let decisionChangeMode = false;
  let editingRequestId = null;
  let editingApprovedRequest = false;
  let toastTimer;
  let maxAttachmentSize = 10 * 1024 * 1024;
  let maxAttachmentMb = 10;
  const user = () => currentUser;
  const isAdmin = () => user()?.role === 'admin';
  function navigateTo(next) {
    if (!next || next === page) return;
    pageHistory.push(page);
    if (pageHistory.length > 30) pageHistory.shift();
    page = next;
    render();
  }
  const displayName = id => state.users.find(u => u.id === id)?.name || 'Përdorues i panjohur';
  const initials = name => String(name || '?').trim().split(/\s+/).slice(0, 2).map(s => s[0]?.toUpperCase()).join('') || '?';
  async function api(path, options = {}) {
    const headers = { ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...(options.headers || {}) };
    const response = await fetch(path, { ...options, headers, cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) { location.href = '/'; throw new Error('Kyçu përsëri për të vazhduar.'); }
    if (response.status === 428) { location.replace('/change-password.html'); throw new Error('Ndërro fjalëkalimin para se të vazhdosh.'); }
    if (!response.ok) throw new Error(data.error || 'Veprimi nuk u krye.');
    return data;
  }
  async function refresh() {
    try {
      const data = await api('/api/snapshot', { method: 'GET', headers: {} });
      state = data; currentUser = data.user; currentUserId = currentUser.id; render();
    } catch (err) { toast(err.message || 'Nuk u lidh me serverin.'); }
  }
  api('/api/status', { method: 'GET', headers: {} }).then(meta => {
    if (Number.isFinite(meta.maxAttachmentSize) && meta.maxAttachmentSize > 0) maxAttachmentSize = meta.maxAttachmentSize;
    if (Number.isFinite(meta.maxAttachmentMb) && meta.maxAttachmentMb > 0) maxAttachmentMb = meta.maxAttachmentMb;
    const hint = $('#attachmentSizeHint');
    if (hint) hint.textContent = `PDF, JPG ose PNG · deri në ${maxAttachmentMb} MB · dokumentin e sheh vetëm ti dhe adminët`;
  }).catch(() => {});
  const toast = message => { const el = $('#toast'); el.textContent = window.IllyriComI18n?.translate(message) || message; el.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), message.length > 90 ? 6000 : 2700); };
  const currentLocale = () => window.IllyriComI18n?.locale || 'en-US';
  const fmt = (date, opts = { day: 'numeric', month: 'long', year: 'numeric' }) => date ? new Intl.DateTimeFormat(currentLocale(), opts).format(new Date(`${date.slice(0, 10)}T12:00:00`)) : '—';
  const halfDayLabel = period => period === 'morning' ? 'Gjysmë dite paradite · 08:00–12:00' : period === 'afternoon' ? 'Gjysmë dite pasdite · 12:00–16:00' : '';
  const rangeLabel = r => `${r.start === r.end ? fmt(r.start) : `${fmt(r.start, { day: 'numeric', month: 'long' })} – ${fmt(r.end, { day: 'numeric', month: 'long', year: 'numeric' })}`}${r.halfDayPeriod ? ` · ${halfDayLabel(r.halfDayPeriod)}` : ''}`;
  const statusName = s => ({ pending: 'Në pritje', approved: 'Miratuar', declined: 'Refuzuar', cancelled: 'Anuluar' }[s] || s);
  const statusTag = s => `<span class="status ${esc(s)}">${statusName(s)}</span>`;
  const auditSentence = e => ['shtoi punëtorin', 'ndryshoi emrin e punëtorit', 'çaktivizoi llogarinë', 'riaktivizoi llogarinë'].includes(e.action)
    ? `${esc(e.action)} <b>${esc(e.target)}</b>`
    : `${esc(e.action)} <b>${esc(e.target)}</b> për <b>${esc(displayName(e.userId))}</b>`;
  const owned = () => state.requests.filter(r => r.userId === currentUserId);
  const relevant = () => isAdmin() ? state.requests : owned();
  const pendingCount = () => state.requests.filter(r => r.status === 'pending' || r.change?.status === 'pending').length;
  const attachmentLink = r => r.attachment
    ? `<a class="tiny-action attachment-link" href="/api/attachments/${encodeURIComponent(r.attachment.id)}" title="${esc(r.attachment.name)}">↓ Dokumenti</a>`
    : !isAdmin() && r.status === 'pending'
      ? `<label class="tiny-action upload-action">＋ Bashkëngjit<input type="file" data-upload-to="${esc(r.id)}" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" hidden></label>`
      : '<span class="muted">—</span>';
  const teamsSyncStatus = r => {
    if (r.status !== 'approved') return '<span class="muted">—</span>';
    if (r.teamsTotal) return `<span class="teams-sync ${r.teamsFailed ? 'needs-sync' : 'synced'}">${r.teamsSynced}/${r.teamsTotal}</span>${r.teamsFailed ? ` <button class="tiny-action" data-sync-teams="${esc(r.id)}">Riprovo</button>` : ''}`;
    return r.end >= ymd(new Date()) ? `<button class="tiny-action" data-sync-teams="${esc(r.id)}">Sinkronizo</button>` : '<span class="muted">—</span>';
  };
  const bellIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/></svg>';
  const navAdmin = [['dashboard', '◫', 'Përmbledhja'], ['inbox', '▤', 'Inboxi', pendingCount()], ['calendar', '▦', 'Kalendari'], ['history', '◷', 'Historiku'], ['activity', '↻', 'Ndryshimet'], ['notifications', bellIcon, 'Njoftimet'], ['team', '♧', 'Përdoruesit']];
  const navWorker = [['dashboard', '◫', 'Përmbledhja'], ['mine', '▤', 'Pushimet e mia'], ['calendar', '▦', 'Kalendari'], ['history', '◷', 'Historiku'], ['notifications', bellIcon, 'Njoftimet']];
  function renderNav() {
    const items = isAdmin() ? navAdmin : navWorker;
    if (!items.some(i => i[0] === page)) page = 'dashboard';
    $('#navigation').innerHTML = items.map(([key, icon, label, count]) => `<button class="nav-item ${page === key ? 'active' : ''}" data-page="${key}"><span class="nav-icon">${icon}</span>${label}${count ? `<span class="nav-count">${count}</span>` : ''}</button>`).join('');
    $$('#navigation .nav-item').forEach(b => b.addEventListener('click', () => { navigateTo(b.dataset.page); closeMobileMenu(); }));
  }
  function closeMobileMenu() {
    document.body.classList.remove('menu-open');
    $('#menuToggle')?.setAttribute('aria-expanded', 'false');
    $('#menuToggle')?.setAttribute('aria-label', 'Hap menynë');
  }
  function userRow(id, sub = '') {
    const name = displayName(id);
    return `<div class="person"><span class="person-avatar">${esc(initials(name))}</span><span><span class="person-name">${esc(name)}</span>${sub ? `<span class="person-sub">${esc(sub)}</span>` : ''}</span></div>`;
  }
  function emptyState(title, copy) { return `<div class="empty-state"><div class="empty-icon">◷</div><b>${esc(title)}</b>${esc(copy)}</div>`; }
  function requestTable(items, { decisions = false, compact = false } = {}) {
    if (!items.length) return emptyState('Nuk ka kërkesa këtu', 'Kërkesat do të shfaqen këtu sapo të krijohen.');
    const workerActions = !isAdmin() && !compact;
    return `<div class="table-scroll"><table class="data-table"><thead><tr>${isAdmin() ? '<th>PUNËTORI</th>' : ''}<th>PERIUDHA</th><th>LLOJI</th>${compact ? '' : '<th>DATA E KËRKESËS</th>'}<th>STATUSI</th><th>DOKUMENTI</th>${isAdmin() ? '<th>TEAMS</th>' : ''}${decisions || workerActions ? '<th>VEPRIMET</th>' : ''}</tr></thead><tbody>${items.map(r => `<tr>${isAdmin() ? `<td>${userRow(r.userId)}</td>` : ''}<td>${esc(rangeLabel(r))}${r.change?.status==='pending'&&isAdmin()?`<span class="person-sub">Ndryshim i kërkuar: ${esc(r.change.action==='cancel'?'anulim':`${fmt(r.change.start)} – ${fmt(r.change.end)}${r.change.halfDayPeriod?` · ${halfDayLabel(r.change.halfDayPeriod)}`:''}`)}</span>`:''}</td><td>${esc(r.type)}</td>${compact ? '' : `<td>${esc(fmt((r.createdAt || '').slice(0, 10)))}</td>`}<td>${statusTag(r.status)}${r.decidedBy ? `<span class="person-sub">nga ${esc(r.decidedBy)} · ${esc(fmt((r.decidedAt||'').slice(0,10)))}</span>` : ''}${r.change?.status==='pending'&&!isAdmin()?'<span class="person-sub">Ndryshimi pret miratimin</span>':''}</td><td>${attachmentLink(r)}</td>${isAdmin() ? `<td>${teamsSyncStatus(r)}</td>` : ''}${decisions ? `<td>${r.change?.status==='pending' && r.userId !== currentUserId ? `<div class="row-actions"><button class="tiny-action approve" data-change-decision="approved" data-id="${esc(r.id)}">✓ Mirato ndryshimin</button><button class="tiny-action decline" data-change-decision="declined" data-id="${esc(r.id)}">× Refuzo</button></div>` : r.status === 'pending' && r.userId !== currentUserId ? `<div class="row-actions"><button class="tiny-action approve" data-decision="approved" data-id="${esc(r.id)}">✓ Mirato</button><button class="tiny-action decline" data-decision="declined" data-id="${esc(r.id)}">× Refuzo</button></div>` : '<span class="muted">—</span>'}</td>` : workerActions ? `<td>${r.status==='pending'?`<div class="row-actions"><button class="tiny-action" data-edit-request="${esc(r.id)}">Ndrysho</button><button class="tiny-action decline" data-cancel-request="${esc(r.id)}">Tërhiq</button></div>`:r.status==='approved'&&r.change?.status!=='pending'?`<div class="row-actions"><button class="tiny-action" data-edit-request="${esc(r.id)}">Ndrysho</button><button class="tiny-action decline" data-cancel-request="${esc(r.id)}">Kërko anulim</button></div>`:r.status==='approved'&&r.change?.status==='pending'?'<span class="muted">Ndryshim në pritje</span>':'<span class="muted">—</span>'}</td>` : ''}</tr>`).join('')}</tbody></table></div>`;
  }
  function activityMarkup(events, limit = 5) {
    if (!events.length) return emptyState('Ende pa ndryshime', 'Veprimet mbi kërkesat do të regjistrohen këtu.');
    return `<div class="activity-list">${events.slice(0, limit).map(e => `<div class="activity-item"><span class="activity-dot">${e.action === 'kërkoi' ? '＋' : e.action === 'miratoi' ? '✓' : e.action === 'refuzoi' ? '×' : '✎'}</span><div class="activity-copy"><b>${esc(e.actor)}</b> ${auditSentence(e)}${e.detail?`<div class="activity-time">${esc(e.detail)}</div>`:''}<div class="activity-time">${esc(fmt((e.at || '').slice(0, 10)))} · ${new Intl.DateTimeFormat(currentLocale(), { hour: '2-digit', minute: '2-digit' }).format(new Date(e.at || Date.now()))}</div></div></div>`).join('')}</div>`;
  }
  function pageHeader(kicker, title, subtitle, action = '') { return `<div class="page-title-row"><div><div class="eyebrow">${kicker}</div><h1>${title}</h1><p class="page-subtitle">${subtitle}</p></div>${action}</div>`; }
  function requestButton(label = 'Kërko pushim') { return `<button class="button button-gold" id="newRequest"><span style="font-size:16px">＋</span>${label}</button>`; }
  function statCard(label, value, caption, icon, highlight = false, destination = null) {
    const tag = destination ? 'button' : 'div';
    const attrs = destination ? `type="button" data-stat-dialog="${destination.dialog}"` : '';
    return `<${tag} class="stat-card ${highlight ? 'highlight' : ''}${destination ? ' stat-card-action' : ''}" ${attrs}><div class="stat-head">${label}<span class="stat-icon">${icon}</span></div><div class="stat-value">${value}</div><div class="stat-caption">${caption}</div></${tag}>`;
  }
  function openStatDialog(kind) {
    const dialog=$('#statDialog'), title=$('#statDialogTitle'), body=$('#statDialogBody');
    if(!dialog||!title||!body)return;
    const requests={
      pending: state.requests.filter(r=>r.status==='pending'||r.change?.status==='pending').sort((a,b)=>b.createdAt.localeCompare(a.createdAt)),
      approved: state.requests.filter(r=>r.status==='approved').sort((a,b)=>b.start.localeCompare(a.start)),
      declined: state.requests.filter(r=>r.status==='declined').sort((a,b)=>b.start.localeCompare(a.start))
    };
    const headings={pending:'Kërkesat në pritje',approved:'Pushimet e miratuara',declined:'Pushimet e refuzuara',team:'Punëtorët aktivë'};
    title.textContent=headings[kind]||'Detajet';
    if(kind==='team'){
      const employees=state.users.filter(u=>u.role==='employee'&&u.active);
      body.innerHTML=employees.length?`<div class="stat-account-list">${employees.map(e=>`<div class="stat-account-row"><span class="person-avatar">${esc(initials(e.name))}</span><b class="person-name">${esc(e.name)}</b><code>${esc(e.username)}</code><span class="role-pill employee-role">Punëtor</span></div>`).join('')}</div>`:emptyState('Nuk ka punëtorë aktivë','Punëtorët aktivë do të shfaqen këtu.');
    }else{
      const rows=requests[kind]||[];
      body.innerHTML=rows.length?requestTable(rows,{decisions:false}):emptyState('Nuk ka kërkesa këtu','Kërkesat do të shfaqen këtu sapo të krijohen.');
    }
    dialog.showModal();
    window.IllyriComI18n?.apply(dialog);
  }
  function dashboard() {
    const mine = owned(); const pending = mine.filter(r => r.status === 'pending' || r.change?.status === 'pending').length;
    const approved = mine.filter(r => r.status === 'approved');
    if (isAdmin()) {
      const all = state.requests;
      const waiting = all.filter(r => r.status === 'pending' || r.change?.status === 'pending');
      const accepted = all.filter(r => r.status === 'approved' && r.start.startsWith(String(currentYear)));
      return `${pageHeader('PANELI I ADMINISTRATORIT', 'Mirë se u ktheve, ' + esc(user().name), 'Përcille aktivitetin e ekipit dhe menaxho kërkesat për pushim.', requestButton())}
        <div class="stats-grid">${statCard('KËRKESA NË PRITJE', waiting.length, 'Kërkojnë shqyrtim', '◷', true, {dialog:'pending'})}${statCard('KËRKESA TË MIRATUARA', all.filter(r => r.status === 'approved').length, 'Gjithsej në arkiv', '✓', false, {dialog:'approved'})}${statCard('KËRKESA TË REFUZUARA', all.filter(r => r.status === 'declined').length, 'Gjithsej në arkiv', '×', false, {dialog:'declined'})}${statCard('ANËTARËT E EKIPIT', state.users.filter(u => u.role === 'employee' && u.active).length, 'Punëtorë aktivë', '♧', false, {dialog:'team'})}</div>
        <div class="dashboard-grid"><section class="panel"><div class="panel-head"><div><div class="panel-title">Kërkesat e fundit</div><div class="panel-subtitle">${waiting.length} kërkesa presin përgjigje</div></div><button class="text-button" data-goto="inbox">Hap inboxin →</button></div>${requestTable([...waiting].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,5), { decisions: true, compact: true })}</section><section class="panel"><div class="panel-head"><div><div class="panel-title">Aktiviteti i fundit</div><div class="panel-subtitle">Ndryshimet nga administratorët</div></div><button class="text-button" data-goto="activity">Shiko të gjitha →</button></div>${activityMarkup(state.audit, 5)}</section></div>
        <section class="panel" style="margin-top:17px"><div class="panel-head"><div><div class="panel-title">Pushimet e ekipit këtë vit</div><div class="panel-subtitle">${accepted.length} kërkesa të miratuara në ${currentYear}</div></div><button class="text-button" data-goto="calendar">Hap kalendarin →</button></div>${requestTable(accepted.sort((a,b)=>a.start.localeCompare(b.start)).slice(0,5), { compact: true })}</section>`;
    }
    return `<div class="welcome-card"><div><div class="eyebrow">ILLYRICOM · PUSHIMET</div><div class="welcome-title">Përshëndetje, ${esc(user().name)} 👋</div><div class="welcome-copy">Pushimet dhe kërkesat e tua, të gjitha në një vend.</div></div><div class="welcome-actions">${requestButton('Kërko pushim')}</div></div>
      <div class="stats-grid">${statCard('KËRKESA NË PRITJE', pending, 'Në shqyrtim nga adminët', '◷', true)}${statCard('TË MIRATUARA', approved.length, 'Në gjithë historikun', '✓')}${statCard('DITË TË MBETURA', formatDays(balanceTotal(currentUserId,currentYear)), 'Bilanci yt për vitin aktual', '▦')}${statCard('PUSHIME TË ARDHSHME', mine.filter(r=>r.status==='approved'&&r.start>=ymd(new Date())).length, 'Vetëm kërkesat e tua', '♧')}</div>
      <div class="dashboard-grid"><section class="panel"><div class="panel-head"><div><div class="panel-title">Kërkesat e mia</div><div class="panel-subtitle">Statusi i kërkesave të tua</div></div><button class="text-button" data-goto="mine">Shiko të gjitha →</button></div>${requestTable([...mine].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,5), { compact: true })}</section><section class="panel"><div class="panel-head"><div><div class="panel-title">Pushimet e mia të ardhshme</div><div class="panel-subtitle">Kërkesat e tua të miratuara</div></div><button class="text-button" data-goto="calendar">Kalendar →</button></div>${upcomingTeamMarkup()}</section></div>`;
  }
  function workingDays(start, end) { let count = 0; const d = new Date(`${start}T12:00:00`), last = new Date(`${end}T12:00:00`); while (d <= last) { if (d.getDay() !== 0 && d.getDay() !== 6) count++; d.setDate(d.getDate() + 1); } return count; }
  function formatDays(value) { return new Intl.NumberFormat(currentLocale(), { maximumFractionDigits: 1 }).format(Number(value) || 0); }
  function balanceRow(userId, year) { return (state.leaveBalances || []).find(row => row.userId === userId && Number(row.year) === Number(year)); }
  function balanceParts(userId, year) {
    const row = balanceRow(userId, year);
    if (row) return { remaining: Number(row.remainingDays) || 0, carryover: Number(row.carryoverDays) || 0, expires: row.carryoverExpiresOn || null };
    if (year > 2026) {
      const previous = balanceRow(userId, year - 1);
      return { remaining: 0, carryover: Number(previous?.remainingDays) || 0, expires: `${year}-06-30` };
    }
    return { remaining: 0, carryover: 0, expires: null };
  }
  function balanceTotal(userId, year, asOf = ymd(new Date())) {
    const parts = balanceParts(userId, year);
    return parts.remaining + (parts.expires && asOf <= parts.expires ? parts.carryover : 0);
  }
  function leaveDaysByYear(start, end, halfDayPeriod = null) {
    const result = new Map();
    if (!start || !end || end < start) return result;
    const from = new Date(`${start}T00:00:00Z`), to = new Date(`${end}T00:00:00Z`);
    for (const date = new Date(from); date <= to; date.setUTCDate(date.getUTCDate() + 1)) {
      const weekday = date.getUTCDay(); if (weekday === 0 || weekday === 6) continue;
      const year = date.getUTCFullYear(), month = date.getUTCMonth(), day = date.getUTCDate();
      const amount = halfDayPeriod && start === end ? 0.5 : 1;
      const row = result.get(year) || { days: 0, carryoverEligibleDays: 0 };
      row.days += amount;
      if (month < 5 || (month === 5 && day <= 30)) row.carryoverEligibleDays += amount;
      result.set(year, row);
    }
    return result;
  }
  function updateRequestBalanceNotice() {
    const notice = $('#requestBalanceNotice'), form = $('#requestForm');
    if (!notice || !form || !currentUser || isAdmin()) return;
    const start = form.elements.start.value, end = form.elements.end.value, half = form.elements.halfDayPeriod.value || null;
    const byYear = leaveDaysByYear(start, end, half);
    const original = editingApprovedRequest ? state.requests.find(r => r.id === editingRequestId) : null;
    const originalByYear = original ? leaveDaysByYear(original.start, original.end, original.halfDayPeriod) : new Map();
    let over = false;
    const tr = value => window.IllyriComI18n?.translate(value) || value;
    const parts = byYear.size ? [...byYear.entries()].map(([year, use]) => {
      const balance = balanceParts(currentUserId, year), eligible = balance.expires && start <= balance.expires ? Math.min(use.days, use.carryoverEligibleDays) : 0;
      const carry = balance.expires && start <= balance.expires ? Math.min(balance.carryover, eligible) : 0;
      const available = balance.remaining + carry + (originalByYear.get(year)?.days || 0);
      if (use.days > available) over = true;
      return `<div><b>${esc(tr(`Bilanci ${year}`))}:</b> ${formatDays(available)} <span>·</span> <b>${esc(tr('Kërkesa'))}:</b> ${formatDays(use.days)}</div>`;
    }) : [`<div><b>${esc(tr(`Bilanci ${currentYear}`))}:</b> ${formatDays(balanceTotal(currentUserId,currentYear))}</div>`];
    notice.classList.toggle('warning', over);
    notice.innerHTML = `${parts.join('')}${over ? `<p>${esc(tr('Kujdes: kjo kërkesë tejkalon bilancin e mbetur. Mund ta dërgosh gjithsesi.'))}</p>` : ''}`;
  }
  function upcomingTeamMarkup() {
    const rows = state.requests.filter(r => r.status === 'approved' && r.userId === currentUserId && r.end >= ymd(new Date())).sort((a,b)=>a.start.localeCompare(b.start)).slice(0,5);
    return rows.length ? `<div class="activity-list">${rows.map(r=>`<div class="activity-item"><span class="activity-dot">▦</span><div class="activity-copy"><b>${esc(displayName(r.userId))}</b><div class="activity-time">${esc(rangeLabel(r))}</div></div>${statusTag(r.status)}</div>`).join('')}</div>` : emptyState('Pa pushime të afërta', 'Pushimet e tua të miratuara do të shfaqen këtu.');
  }
  function inbox() {
    let rows = state.requests.filter(r => requestFilter === 'all' || (requestFilter === 'pending' ? r.status === 'pending' || r.change?.status === 'pending' : r.status === requestFilter)).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
    const f = requestFilter;
    return `${pageHeader('MENAXHIMI I KËRKESAVE', 'Inboxi', 'Shqyrto dhe përgjigju kërkesave të pushimit të ekipit.')}
      <section class="panel"><div class="filter-tabs">${[['all','Të gjitha'],['pending','Në pritje'],['approved','Miratuara'],['declined','Refuzuara']].map(([v,l])=>`<button class="filter-tab ${f===v?'active':''}" data-filter="${v}">${l}${v==='pending'?` (${pendingCount()})`:''}</button>`).join('')}</div>${requestTable(rows, { decisions: true })}</section>`;
  }
  function minePage() {
    return `${pageHeader('KËRKESAT E TUA', 'Pushimet e mia', 'Shiko statusin e kërkesave të tua dhe dërgo kërkesë të re.', requestButton())}<section class="panel">${requestTable(owned().sort((a,b)=>b.createdAt.localeCompare(a.createdAt)), { decisions: false })}</section>`;
  }
  function historyPage() {
    const items = relevant().filter(r => historyYear === 'all' || r.start.slice(0,4) === historyYear).sort((a,b)=>b.start.localeCompare(a.start));
    const years = [...new Set(relevant().map(r=>r.start.slice(0,4)))].sort((a,b)=>b.localeCompare(a));
    return `${pageHeader('ARKIVI I PUSHIMEVE', 'Historiku', 'Kërko në të dhënat e ruajtura nga vitet e mëparshme.')}
      <section class="panel"><div class="panel-head"><div><div class="panel-title">Të gjitha pushimet</div><div class="panel-subtitle">${items.length} regjistrime · Të dhënat nuk fshihen automatikisht</div></div><div class="history-controls"><select class="year-select" id="historyYear"><option value="all">Të gjitha vitet</option>${years.map(y=>`<option ${historyYear===y?'selected':''}>${y}</option>`).join('')}</select><button class="button button-outline" id="exportCsv">↓ Eksporto CSV</button></div></div>${requestTable(items, { decisions: false })}</section>`;
  }
  function activityPage() {
    return `${pageHeader('REGJISTRI I NDRYSHIMEVE', 'Aktiviteti i administratorëve', 'Shiko kush ndryshoi çfarë, kur ndodhi dhe cilit punëtor i përket.')}
      <div class="notice">Çdo miratim, refuzim, kërkesë dhe ndryshim llogarie ruhet me emrin e përdoruesit dhe orën.</div><section class="panel"><div class="panel-head"><div><div class="panel-title">Regjistri i veprimeve</div><div class="panel-subtitle">${state.audit.length} ndryshime të regjistruara · sinkronizohen automatikisht</div></div></div><div class="feed-list">${state.audit.length ? state.audit.map(e=>`<div class="feed-row"><span class="feed-avatar">${esc(initials(e.actor))}</span><div class="feed-text"><b>${esc(e.actor)}</b> ${auditSentence(e)}${e.detail?`<div class="activity-time">${esc(e.detail)}</div>`:''}${e.requestId ? (()=>{ const r=state.requests.find(x=>x.id===e.requestId); return r?`<div class="activity-time">${esc(r.type)} · ${esc(rangeLabel(r))}</div>`:'' })() : ''}</div><div class="feed-meta">${esc(fmt((e.at||'').slice(0,10)))}<br>${new Intl.DateTimeFormat(currentLocale(),{hour:'2-digit',minute:'2-digit'}).format(new Date(e.at||Date.now()))}</div></div>`).join('') : emptyState('Ende pa ndryshime','Veprimet e ekipit do të regjistrohen këtu.')}</div></section>`;
  }
  function notificationPage() {
    const pending = isAdmin() ? state.requests.filter(r=>r.status==='pending'||r.change?.status==='pending') : [];
    const events = state.audit.slice(0, 100);
    return `${pageHeader('QENDRA E NJOFTIMEVE','Njoftimet',isAdmin()?'Kërkesat që presin vendim dhe aktiviteti i fundit i ekipit.':'Përgjigjet dhe ndryshimet për pushimet e tua.')}
      ${isAdmin()?`<section class="panel"><div class="panel-head"><div><div class="panel-title">Në pritje të vendimit</div><div class="panel-subtitle">${pending.length} kërkesa ose ndryshime</div></div><button class="text-button" data-goto="inbox">Hap inboxin →</button></div>${requestTable(pending,{decisions:true})}</section>`:''}
      <section class="panel" style="margin-top:15px"><div class="panel-head"><div><div class="panel-title">Aktiviteti i fundit</div><div class="panel-subtitle">Njoftimet bazohen në regjistrin e veprimeve.</div></div></div><div class="feed-list">${events.length?events.map(e=>`<div class="feed-row"><span class="feed-avatar">${esc(initials(e.actor))}</span><div class="feed-text"><b>${esc(e.actor)}</b> ${auditSentence(e)}${e.detail?`<div class="activity-time">${esc(e.detail)}</div>`:''}</div><div class="feed-meta">${esc(fmt((e.at||'').slice(0,10)))}</div></div>`).join(''):emptyState('Nuk ka njoftime','Njoftimet do të shfaqen këtu pas kërkesave ose vendimeve.')}</div></section>`;
  }
  function teamPage() {
    const admins = state.users.filter(u=>u.role==='admin');
    const employees = state.users.filter(u=>u.role==='employee');
    const activeCount = employees.filter(e=>e.active).length;
    return `${pageHeader('PËRDORUESIT', 'Përdoruesit', 'Llogaritë ndahen sipas rolit: administratorë dhe punëtorë.')}
      <section class="panel"><div class="panel-head"><div><div class="panel-title">Shto punëtor</div><div class="panel-subtitle">Username krijohet nga emri; fjalëkalimi caktohet sipas radhës.</div></div></div><form id="addWorkerForm" class="employee-add"><label>Emri i plotë<input required name="name" placeholder="Emri i punëtorit" /></label><div class="password-rule">Fjal&#235;kalimi fillestar duhet t&#235; ndryshohet n&#235; hyrjen e par&#235;.</div><button class="button button-gold" type="submit">＋ Shto llogarinë</button><div class="form-error" id="teamError"></div></form></section>
      <section class="panel role-panel" style="margin-top:15px"><div class="panel-head"><div><div class="panel-title">Administratorët</div><div class="panel-subtitle">${admins.length} llogari administratori · qasje për shqyrtimin e kërkesave</div></div></div>${admins.length ? `<div class="employee-admin-list">${admins.map(a=>`<div class="employee-row account-readonly"><span class="person-avatar">${esc(initials(a.name))}</span><b class="person-name">${esc(a.name)}</b><code>${esc(a.username)}</code><span class="role-pill admin-role">Administrator</span>${a.active?'<span class="status approved">Aktiv</span>':'<span class="status declined">Çaktivizuar</span>'}</div>`).join('')}</div>` : emptyState('Nuk ka administratorë', 'Llogaritë e administratorëve do të shfaqen këtu.')}</section>
      <section class="panel role-panel" style="margin-top:15px"><div class="panel-head"><div><div class="panel-title">Punëtorët</div><div class="panel-subtitle">${employees.length} llogari · ${activeCount} aktivë · historiku ruhet edhe pas çaktivizimit</div></div></div>${employees.length ? `<div class="employee-admin-list">${employees.map(e=>e.active?`<form class="employee-row" data-user="${esc(e.id)}"><span class="person-avatar">${esc(initials(e.name))}</span><b class="person-name">${esc(e.name)}</b><code>${esc(e.username)}</code><span class="role-pill employee-role">Punëtor</span><input class="inline-input" aria-label="Ndrysho emrin" value="${esc(e.name)}" /><button class="tiny-action" type="submit">✓ Ruaj</button><label class="balance-field">${esc(window.IllyriComI18n?.translate('Bilanci i vitit')||'Bilanci i vitit')} ${currentYear}<input type="number" min="0" max="365" step="0.5" value="${Number(balanceTotal(e.id,currentYear))}" data-balance-input="${esc(e.id)}" aria-label="${esc(window.IllyriComI18n?.translate('Ditët e mbetura')||'Ditët e mbetura')}" /></label><button class="tiny-action" type="button" data-save-balance="${esc(e.id)}">✓ ${esc(window.IllyriComI18n?.translate('Ruaj bilancin')||'Ruaj bilancin')}</button><button class="tiny-action decline" type="button" data-deactivate="${esc(e.id)}" data-name="${esc(e.name)}">Çaktivizo</button></form>`:`<div class="employee-row inactive-row"><span class="person-avatar">${esc(initials(e.name))}</span><b class="person-name">${esc(e.name)}</b><code>${esc(e.username)}</code><span class="role-pill employee-role">Punëtor</span><span class="status declined">Çaktivizuar</span><button class="tiny-action approve" type="button" data-reactivate="${esc(e.id)}" data-name="${esc(e.name)}">Rikthe llogarinë</button></div>`).join('')}</div>` : emptyState('Lista është bosh', 'Punëtorët do të shfaqen këtu.')}</section>`;
  }
  function calendarPage() {
    const first = new Date(calendarYear, calendarMonth, 1); const offset = (first.getDay()+6)%7; const start = new Date(calendarYear, calendarMonth, 1-offset);
    const dayNames = ['Hën','Mar','Mër','Enj','Pre','Sht','Die'];
    let cells = dayNames.map(d=>`<div class="day-label">${d}</div>`).join('');
    for(let i=0;i<42;i++){ const d=new Date(start); d.setDate(start.getDate()+i); const iso=ymd(d); const today=d.getMonth()===calendarMonth; const entries=state.requests.filter(r=>r.status==='approved'&&r.start<=iso&&r.end>=iso); cells+=`<div class="calendar-cell"><div class="calendar-date ${today?'':'outside'}">${d.getDate()}</div>${entries.slice(0,2).map(r=>`<div class="calendar-entry approved" title="${esc(displayName(r.userId))} · ${esc(r.type)} · ${r.halfDayPeriod?`${halfDayLabel(r.halfDayPeriod)} · `:''}Miratoi ${esc(r.decidedBy||'admin')} · ${esc(fmt((r.decidedAt||'').slice(0,10)))}">${esc(displayName(r.userId))}${r.halfDayPeriod?' ½':''}${isAdmin()&&r.decidedBy?` <span class="calendar-audit-marker">✓ ${esc(initials(r.decidedBy))}</span>`:''}</div>`).join('')}${entries.length>2?`<div class="calendar-entry">+${entries.length-2} të tjerë</div>`:''}</div>`; }
    return `${pageHeader('PLANIFIKIMI I PUSHIMEVE','Kalendari',isAdmin()?'Pushimet e miratuara të ekipit.':'Pushimet e tua të miratuara.')}
      <section class="panel calendar-panel"><div class="calendar-toolbar"><div class="month-nav"><button id="prevMonth" aria-label="Muaji paraprak">‹</button><strong>${esc(new Intl.DateTimeFormat(currentLocale(),{month:'long'}).format(first))} ${calendarYear}</strong><button id="nextMonth" aria-label="Muaji vijues">›</button></div><button class="button button-outline" id="todayMonth">Sot</button></div><div class="calendar-grid">${cells}</div><div class="activity-time" style="padding:12px 1px 0">Shfaqen vetëm kërkesat e miratuara.</div></section>`;
  }
  function renderPage() {
    const map = { dashboard, inbox, mine: minePage, history: historyPage, activity: activityPage, notifications: notificationPage, team: teamPage, calendar: calendarPage };
    const crumb = { dashboard:'Përmbledhja', inbox:'Inboxi', mine:'Pushimet e mia', history:'Historiku', activity:'Ndryshimet', notifications:'Njoftimet', team:'Përdoruesit', calendar:'Kalendari' };
    $('#crumb').textContent = crumb[page] || 'Përmbledhja';
    $('#page').innerHTML = (map[page] || dashboard)();
    const openRequest = () => { editingRequestId=null; editingApprovedRequest=false; $('#formError').textContent=''; const form=$('#requestForm'); form.reset(); const today=ymd(new Date()); form.elements.start.min=today; form.elements.end.min=today; $('#requestDialog h2').textContent='Kërko pushim'; form.querySelector('[type="submit"]').textContent='Dërgo kërkesën →'; const attachment=form.elements.attachment?.closest('label'); if(attachment)attachment.hidden=false; updateRequestBalanceNotice(); $('#requestDialog').showModal(); };
    $('#newRequest')?.addEventListener('click',openRequest);
    $$('[data-goto]').forEach(b=>b.addEventListener('click',()=>{if(b.dataset.filter)requestFilter=b.dataset.filter;if(b.dataset.goto===page)render();else navigateTo(b.dataset.goto);}));
    $$('[data-stat-dialog]').forEach(b=>b.addEventListener('click',()=>openStatDialog(b.dataset.statDialog)));
    $$('[data-filter]').forEach(b=>b.addEventListener('click',()=>{requestFilter=b.dataset.filter;render();}));
    $$('[data-decision]').forEach(b=>b.addEventListener('click',()=>openDecision(b.dataset.id,b.dataset.decision)));
    $$('[data-change-decision]').forEach(b=>b.addEventListener('click',()=>openDecision(b.dataset.id,b.dataset.changeDecision,true)));
    $$('[data-edit-request]').forEach(b=>b.addEventListener('click',()=>editRequest(b.dataset.editRequest)));
    $$('[data-cancel-request]').forEach(b=>b.addEventListener('click',()=>cancelRequest(b.dataset.cancelRequest)));
    $$('[data-upload-to]').forEach(input=>input.addEventListener('change',async()=>{const file=input.files?.[0];if(!file)return;try{await uploadAttachment(input.dataset.uploadTo,file);await refresh();toast('Dokumenti u bashkëngjit.');}catch(err){toast(err.message);input.value='';}}));
    $$('[data-sync-teams]').forEach(button=>button.addEventListener('click',async()=>{button.disabled=true;try{const result=await api(`/api/requests/${encodeURIComponent(button.dataset.syncTeams)}/teams-sync`,{method:'POST',body:'{}'});await refresh();const sync=result.teamsSync;if(!sync.configured)toast('Lidhja me Teams pret konfigurimin e Microsoft 365.');else if(sync.failed)toast(`Teams u sinkronizua në ${sync.synced}/${sync.total} kalendarë.`);else toast('Pushimi u sinkronizua në kalendarët e Teams.');}catch(err){button.disabled=false;toast(err.message);}}));
    $('#historyYear')?.addEventListener('change',e=>{historyYear=e.target.value;render();});
    $('#exportCsv')?.addEventListener('click',exportCsv);
    $('#prevMonth')?.addEventListener('click',()=>shiftMonth(-1)); $('#nextMonth')?.addEventListener('click',()=>shiftMonth(1));
    $('#todayMonth')?.addEventListener('click',()=>{calendarMonth=new Date().getMonth();calendarYear=new Date().getFullYear();render();});
    $$('.employee-row').forEach(form=>form.addEventListener('submit',async e=>{e.preventDefault();const val=$('.inline-input',form).value.trim();if(!val){toast('Shkruaj emrin e punëtorit.');return;}try{await api(`/api/users/${encodeURIComponent(form.dataset.user)}`,{method:'PATCH',body:JSON.stringify({name:val})});await refresh();toast('Emri u ruajt dhe ndryshimi u regjistrua.');}catch(err){toast(err.message);}}));
    $$('[data-save-balance]').forEach(button=>button.addEventListener('click',async()=>{const id=button.dataset.saveBalance,input=$(`[data-balance-input="${CSS.escape(id)}"]`),days=Number(input?.value);if(!Number.isFinite(days)||days<0||days>365||Math.round(days*2)!==days*2){toast('Bilanci duhet të jetë nga 0 deri në 365 ditë, me hapa prej gjysmë dite.');return;}button.disabled=true;try{await api(`/api/users/${encodeURIComponent(id)}/leave-balance`,{method:'PATCH',body:JSON.stringify({year:currentYear,days})});await refresh();toast('Bilanci i pushimeve u ruajt.');}catch(err){toast(err.message);}finally{button.disabled=false;}}));
    $$('[data-deactivate]').forEach(button=>button.addEventListener('click',async()=>{const name=button.dataset.name;const question=`Çaktivizo llogarinë e ${name}? Qasja do të hiqet, por historiku i pushimeve do të ruhet.`;if(!confirm(window.IllyriComI18n?.translate(question)||question))return;try{await api(`/api/users/${encodeURIComponent(button.dataset.deactivate)}/deactivate`,{method:'POST',body:'{}'});await refresh();toast(`Llogaria e ${name} u çaktivizua.`);}catch(err){toast(err.message);}}));
    $$('[data-reactivate]').forEach(button=>button.addEventListener('click',async()=>{const name=button.dataset.name;try{await api(`/api/users/${encodeURIComponent(button.dataset.reactivate)}/restore`,{method:'POST',body:'{}'});await refresh();toast(`Llogaria e ${name} u rikthye.`);}catch(err){toast(err.message);}}));
    $('#addWorkerForm')?.addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget;$('#teamError').textContent='';try{const created=await api('/api/users',{method:'POST',body:JSON.stringify({name:f.elements.name.value})});f.reset();await refresh();toast(`Llogaria u krijua · username: ${created.username} · fjalëkalimi: ${created.password}`);}catch(err){$('#teamError').textContent=err.message;}});
  }
  async function uploadAttachment(requestId, file) {
    if (file.size > maxAttachmentSize) throw new Error(`Skedari duhet të jetë deri në ${maxAttachmentMb} MB.`);
    const payload = new FormData(); payload.append('file', file);
    return api(`/api/requests/${encodeURIComponent(requestId)}/attachment`, { method: 'POST', body: payload });
  }
  function shiftMonth(step){calendarMonth+=step;if(calendarMonth<0){calendarMonth=11;calendarYear--}if(calendarMonth>11){calendarMonth=0;calendarYear++}render();}
  function openDecision(id,status,changeMode=false){const r=state.requests.find(x=>x.id===id);if(!r||(!changeMode&&r.status!=='pending')||(changeMode&&r.change?.status!=='pending'))return;decisionRequestId=id;decisionChangeMode=changeMode;const accept=status==='approved';const change=r.change;$('#decisionTitle').textContent=changeMode?(accept?'Mirato ndryshimin':'Refuzo ndryshimin'):(accept?'Mirato kërkesën':'Refuzo kërkesën');const proposal=changeMode?(change.action==='cancel'?'Kërkohet anulimi i pushimit':`Propozim: ${fmt(change.start)} – ${fmt(change.end)}${change.halfDayPeriod?` · ${halfDayLabel(change.halfDayPeriod)}`:''} · ${change.type}`):`${rangeLabel(r)} · ${r.type}`;$('#decisionSummary').textContent=`${displayName(r.userId)} · ${proposal}`;$('#decisionSubmit').textContent=accept?(changeMode?'Mirato ndryshimin':'Mirato pushimin'):'Refuzo kërkesën';$('#decisionSubmit').dataset.status=status;$('#decisionForm').reset();$('#decisionDialog').showModal();}
  function editRequest(id){const r=state.requests.find(x=>x.id===id);if(!r||!['pending','approved'].includes(r.status))return;editingRequestId=id;editingApprovedRequest=r.status==='approved';const f=$('#requestForm');$('#formError').textContent='';f.elements.start.value=r.start;f.elements.end.value=r.end;f.elements.type.value=r.type;f.elements.note.value=r.note||'';f.elements.halfDayPeriod.value=r.halfDayPeriod||'';const today=ymd(new Date());f.elements.start.min=today;f.elements.end.min=today;$('#requestDialog h2').textContent=editingApprovedRequest?'Kërko ndryshim të pushimit':'Ndrysho kërkesën';f.querySelector('[type="submit"]').textContent=editingApprovedRequest?'Dërgo te adminët →':'Ruaj ndryshimet →';const attachment=f.elements.attachment?.closest('label');if(attachment)attachment.hidden=true;updateRequestBalanceNotice();$('#requestDialog').showModal();}
  async function cancelRequest(id){const r=state.requests.find(x=>x.id===id);if(!r)return;const approved=r.status==='approved';const question=approved?'Kërko anulimin e pushimit të miratuar? Adminët duhet ta miratojnë anulimin.':'Tërhiq kërkesën në pritje?';if(!confirm(window.IllyriComI18n?.translate(question)||question))return;try{if(approved)await api(`/api/requests/${encodeURIComponent(id)}/changes`,{method:'POST',body:JSON.stringify({action:'cancel'})});else await api(`/api/requests/${encodeURIComponent(id)}/cancel`,{method:'POST',body:'{}'});await refresh();toast(approved?'Kërkesa për anulim iu dërgua adminëve.':'Kërkesa u tërhoq.');}catch(err){toast(err.message);}}
  function exportCsv(){const tr=s=>window.IllyriComI18n?.translate(s)||s;const rows=relevant().sort((a,b)=>b.start.localeCompare(a.start));const head=isAdmin()?['Punëtori','Lloji','Fillimi','Mbarimi','Statusi','Kërkuar më','Vendosur nga','Shënimi']:['Lloji','Fillimi','Mbarimi','Statusi','Kërkuar më','Shënimi'];const lines=[head.map(tr),...rows.map(r=>isAdmin()?[displayName(r.userId),tr(r.type),r.start,r.end,tr(statusName(r.status)),(r.createdAt||'').slice(0,10),r.decidedBy||'',r.note||'']:[tr(r.type),r.start,r.end,tr(statusName(r.status)),(r.createdAt||'').slice(0,10),r.note||''])].map(row=>row.map(v=>`"${String(v).replaceAll('"','""')}"`).join(','));const blob=new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`illyricom-leave-${historyYear==='all'?'history':historyYear}.csv`;a.click();URL.revokeObjectURL(a.href);}
  function render() {
    const u=user(); if(!u)return;
    $('#sidebarName').textContent=u.name; $('#sidebarRole').textContent=isAdmin()?'Administrator':'Punëtor'; $('#sidebarAvatar').textContent=initials(u.name);
    const avatarUrl=u.photoUpdatedAt?`/api/users/${encodeURIComponent(u.id)}/photo?v=${encodeURIComponent(u.photoUpdatedAt)}`:'';
    for(const avatar of [$('#sidebarAvatar'),$('#topAvatar')]){avatar.textContent='';if(avatarUrl){const img=document.createElement('img');img.src=avatarUrl;img.alt='';img.className='avatar-photo';img.onerror=()=>{avatar.textContent=initials(u.name);};avatar.append(img);}else avatar.textContent=initials(u.name);}
    $('#topName').textContent=u.name;
    const accountCount=$('#accountCount'); if(accountCount&&isAdmin()) accountCount.textContent=`${state.users.length} llogari në sistem`;
    $('#bell').onclick=()=>navigateTo('notifications');
    const backButton=$('#backButton');
    if(backButton){backButton.disabled=pageHistory.length===0;backButton.onclick=()=>{if(!pageHistory.length)return;page=pageHistory.pop();render();};}
    const closeStatDialog=$('#closeStatDialog');if(closeStatDialog)closeStatDialog.onclick=()=>$('#statDialog')?.close();
    $('#accountMenuToggle').onclick=()=>{const menu=$('#accountMenu'),open=menu.hidden;menu.hidden=!open;$('#accountMenuToggle').setAttribute('aria-expanded',String(open));};
    const openProfileInfo=()=>{const form=$('#accountSettingsForm');form.elements.name.value=u.name;form.elements.photo.value='';form.elements.currentPassword.value='';form.elements.newPassword.value='';form.elements.confirmPassword.value='';$('#settingsError').textContent='';$('#passwordError').textContent='';$('#accountMenu').hidden=true;$('#accountMenuToggle').setAttribute('aria-expanded','false');$('#accountSettingsDialog').showModal();};
    $('#openSettings').onclick=openProfileInfo;
    $('#openProfileInfo').onclick=openProfileInfo;
    $('#logout').onclick=async()=>{try{await api('/api/logout',{method:'POST',body:'{}'});}finally{location.href='/'}};
    $('#notificationDot').style.display=isAdmin()&&pendingCount()?'block':'none';
    $('#todayLabel').textContent=new Intl.DateTimeFormat(currentLocale(),{weekday:'short',day:'numeric',month:'long'}).format(new Date());
    renderNav(); renderPage();
  }
  $('#menuToggle')?.addEventListener('click', () => {
    const open = !document.body.classList.contains('menu-open');
    document.body.classList.toggle('menu-open', open);
    $('#menuToggle').setAttribute('aria-expanded', String(open));
    $('#menuToggle').setAttribute('aria-label', open ? 'Mbyll menynë' : 'Hap menynë');
  });
  $('#sidebarBackdrop')?.addEventListener('click', closeMobileMenu);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') { closeMobileMenu(); $('#accountMenu').hidden=true; $('#accountMenuToggle').setAttribute('aria-expanded','false'); } });
  document.addEventListener('click',event=>{if(!event.target.closest('.account-control')){$('#accountMenu').hidden=true;$('#accountMenuToggle').setAttribute('aria-expanded','false');}});
  window.addEventListener('illyricom-language-change',()=>{if(currentUser)render();});
  ['start','end','halfDayPeriod'].forEach(name=>$('#requestForm').elements[name].addEventListener('change',updateRequestBalanceNotice));
  $('#requestForm').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget;const start=f.elements.start.value,end=f.elements.end.value,error=$('#formError');error.textContent='';const halfDayPeriod=f.elements.halfDayPeriod.value||null;if(!start||!end||end<start){error.textContent='Zgjidh data të vlefshme; data e mbarimit duhet të jetë pas fillimit.';return;}if(start<ymd(new Date())){error.textContent='Data e fillimit nuk mund të jetë në të kaluarën.';return;}if(halfDayPeriod&&start!==end){error.textContent='Gjysmëdita duhet të jetë vetëm në një datë.';return;}const file=f.elements.attachment?.files?.[0];if(!editingRequestId&&file&&file.size>maxAttachmentSize){error.textContent=`Dokumenti duhet të jetë deri në ${maxAttachmentMb} MB.`;return;}const submit=f.querySelector('[type="submit"]');submit.disabled=true;try{const payload={start,end,type:f.elements.type.value,note:f.elements.note.value.trim(),halfDayPeriod};let result;if(editingRequestId){result=await api(editingApprovedRequest?`/api/requests/${encodeURIComponent(editingRequestId)}/changes`:`/api/requests/${encodeURIComponent(editingRequestId)}`,{method:editingApprovedRequest?'POST':'PATCH',body:JSON.stringify(editingApprovedRequest?{...payload,action:'edit'}:payload)});}else{result=await api('/api/requests',{method:'POST',body:JSON.stringify(payload)});}let attachmentError='';if(file&&!editingRequestId){try{await uploadAttachment(result.id,file);}catch(err){attachmentError=err.message;}}$('#requestDialog').close();await refresh();toast(attachmentError?`Kërkesa u dërgua. Dokumenti nuk u ngarkua. ${attachmentError}`:editingRequestId?(editingApprovedRequest?'Kërkesa për ndryshim iu dërgua adminëve.':'Kërkesa u ndryshua.'):'Kërkesa u dërgua administratorëve.');}catch(err){error.textContent=err.message;}finally{submit.disabled=false;}});
  $('#decisionForm').addEventListener('submit',async e=>{e.preventDefault();if(!decisionRequestId)return;const status=$('#decisionSubmit').dataset.status;try{const route=decisionChangeMode?'change-decision':'decision';const result=await api(`/api/requests/${encodeURIComponent(decisionRequestId)}/${route}`,{method:'POST',body:JSON.stringify({status,comment:e.currentTarget.elements.comment.value.trim()})});$('#decisionDialog').close();await refresh();if(status==='declined'){toast(decisionChangeMode?'Ndryshimi u refuzua; pushimi fillestar mbetet i miratuar.':'Kërkesa u refuzua.');return;}if(decisionChangeMode&&result.teamsSync?.configured){toast('Ndryshimi u miratua dhe kalendari i Teams u përditësua.');return;}if(decisionChangeMode){toast('Ndryshimi i pushimit u miratua.');return;}const sync=result.teamsSync;if(!sync?.configured)toast('Pushimi u miratua. Lidhja me Teams pret konfigurimin e Microsoft 365.');else if(sync.failed)toast(`Pushimi u miratua; Teams u sinkronizua në ${sync.synced}/${sync.total} kalendarë. Mund të provosh përsëri.`);else toast('Pushimi u miratua dhe u dërgua në kalendarët e Teams.');}catch(err){toast(err.message);}});
  $('#accountSettingsForm').addEventListener('submit',async e=>{e.preventDefault();const f=e.currentTarget,button=f.querySelector('[type="submit"]'),file=f.elements.photo.files?.[0];$('#settingsError').textContent='';if(file&&file.size>2*1024*1024){$('#settingsError').textContent='Fotografia duhet të jetë deri në 2 MB.';return;}button.disabled=true;try{await api('/api/me/profile',{method:'PATCH',body:JSON.stringify({name:f.elements.name.value.trim()})});if(file){const form=new FormData();form.append('photo',file);await api('/api/me/photo',{method:'POST',body:form});}$('#accountSettingsDialog').close();await refresh();toast('Cilësimet u ruajtën.');}catch(err){$('#settingsError').textContent=err.message;await refresh();}finally{button.disabled=false;}});
  $('#changePasswordBtn').addEventListener('click',async()=>{const f=$('#accountSettingsForm'),currentPassword=f.elements.currentPassword.value,newPassword=f.elements.newPassword.value,confirmPassword=f.elements.confirmPassword.value,error=$('#passwordError'),button=$('#changePasswordBtn');error.textContent='';if(newPassword.length<10){error.textContent='Fjalëkalimi i ri duhet t’i ketë të paktën 10 karaktere.';return;}if(newPassword!==confirmPassword){error.textContent='Fjalëkalimet e reja nuk përputhen.';return;}button.disabled=true;try{await api('/api/password',{method:'POST',body:JSON.stringify({currentPassword,newPassword})});f.elements.currentPassword.value='';f.elements.newPassword.value='';f.elements.confirmPassword.value='';toast('Fjalëkalimi u ndryshua.');}catch(err){error.textContent=err.message;}finally{button.disabled=false;}});
  ['currentPassword','newPassword','confirmPassword'].forEach(name=>$('#accountSettingsForm').elements[name].addEventListener('keydown',event=>{if(event.key==='Enter')event.preventDefault();}));
  $$('.close-dialog').forEach(b=>b.addEventListener('click',()=>b.closest('dialog').close()));
  $('#todayLabel').textContent=new Intl.DateTimeFormat(currentLocale(),{weekday:'short',day:'numeric',month:'long'}).format(new Date());
  refresh();
  setInterval(()=>{
    if(document.visibilityState!=='visible')return;
    const editing=$('dialog[open]')||['INPUT','TEXTAREA','SELECT'].includes(document.activeElement?.tagName);
    const before=JSON.stringify({users:state.users,requests:state.requests,leaveBalances:state.leaveBalances,audit:state.audit});
    api('/api/snapshot',{method:'GET',headers:{}}).then(data=>{const next=JSON.stringify({users:data.users,requests:data.requests,leaveBalances:data.leaveBalances,audit:data.audit});if(next!==before&&!editing){state=data;currentUser=data.user;currentUserId=currentUser.id;render();}}).catch(()=>{});
  },10000);
})();
