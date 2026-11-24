// ACH-99 demo: the left sidebar as four peer sections, Channels, Agents, Projects, Machines (ACH-D135).
// Each section folds to its header and can take the whole sidebar. Three ways to do it, drawn with the
// class strings of PodCode's own sidebar primitives (app.css compiles them from web/styles.css):
//   RailSection (header, chevron, count, +)       web/sidebar/Sidebar.tsx
//   AgentRailRow (ACH-D66: one line, one slot)     web/sidebar/Sidebar.tsx
//   ChannelRailRow, ProjectRailRow, RailAction     web/sidebar/Sidebar.tsx
//   SummaryMark, NeedsYouDot, StatusMark pending   web/sidebar/Sidebar.tsx, web/ui/StatusMark.tsx
//   Segmented (option B)                           web/mono/settings.tsx
// No shadows, no single-sided accents, quiet right-hand marks, one-line agent rows.
(function () {
  const A = window.ASSETS;

  // ---------------------------------------------------------------------------- data
  const CHANNELS = [{ name: 'general' }, { name: 'releases', unread: true }, { name: 'reviews', working: true }];
  const LOCAL = [
    { name: 'Ada', ago: '2h' }, { name: 'Bo', ago: '5m' }, { name: 'Cy', working: true }, { name: 'Fen', ago: '1d' },
    { name: 'Jun', ago: '3h', unread: true }, { name: 'Max', needs: true }, { name: 'Ola', ago: '6h' }, { name: 'Rhea', ago: '20m' },
  ];
  const PROJECTS = [
    { name: 'agent-comms-harness', agents: ['Ada', 'Cy', 'Rhea'], working: true, selected: true },
    { name: 'orca-site', agents: ['Bo'] }, { name: 'orcabox', agents: ['Fen', 'Jun'] },
    { name: 'monocode', agents: [] }, { name: 'podcode-docs', agents: ['Ola'] },
  ];
  // Friendly names: ".local" dropped, hyphens to spaces, the user's own rename when there is one (ACH-D135).
  const MACHINES = [
    { name: 'Mac mini', from: 'Akashs-Mac-mini.local', state: 'connected', agents: [
      { name: 'Dee', working: true }, { name: 'Hal', ago: '5m', unread: true }, { name: 'Kai', ago: '1h' }, { name: 'Ivy', ago: '2d' }] },
    { name: 'Studio', from: 'Akashs-Mac-Studio.local', state: 'offline', agents: [{ name: 'Pip', ago: '3d' }, { name: 'Sam', ago: '5d' }] },
  ];

  // ---------------------------------------------------------------------------- primitives
  const icon = (n, cls = 'size-4 shrink-0 opacity-70') => A.icons[n].replace('CLASS', `class="${cls}"`);
  const avatar = (n, cls = 'size-5') => (/size-(3\.5|4)\b/.test(cls) ? A.avatars[n].small : A.avatars[n].large).replace('CLASS', `class="avatar shrink-0 select-none ${cls}"`);
  const spinner = icon('LoaderCircle', 'size-3.5 shrink-0 animate-spin motion-reduce:animate-none text-content/55');
  const needsDot = '<span role="img" aria-label="Needs you" title="Needs you" class="size-1.5 shrink-0 rounded-full bg-warning"></span>';
  const unreadDot = '<span role="img" aria-label="Unread" class="size-1.5 shrink-0 rounded-full bg-content/55"></span>';
  const summary = list => list.some(a => a.needs) ? `<span class="text-[11px] font-medium tabular-nums text-warning">${list.filter(a => a.needs).length}</span>` : list.some(a => a.working) ? spinner : '';

  // web/sidebar/Sidebar.tsx RailSection's header. `tools` are the quiet buttons at its end (+, and the
  // new expand / back-to-all button, the same size-5 ghost button as +). `hover` draws the pointer on it.
  const ghost = (ic, label, on = false) => `<button type="button" title="${label}" aria-label="${label}" class="grid size-5 shrink-0 place-items-center rounded-md transition-colors duration-150 hover:bg-content/8 hover:text-content ${on ? 'bg-content/8 text-content' : 'text-content/50'}">${icon(ic, 'size-3.5')}</button>`;
  const header = ({ title, count, folded = false, mark = '', words = '', tools = '', hover = false, lead = '' }) =>
    `<div class="group/section flex items-center gap-1 px-3 pb-1.5 pt-1"><h2 class="flex min-w-0 flex-1"><button type="button" aria-expanded="${!folded}" class="-ml-0.5 flex h-5 min-w-0 items-center gap-1.5 rounded px-1 text-xs font-normal leading-5 transition-colors duration-150 hover:text-content ${hover ? 'text-content' : 'text-content/50'}">${lead || icon(folded ? 'ChevronRight' : 'ChevronDown', `-ml-0.5 size-2.5 shrink-0 ${folded || hover ? 'opacity-70' : 'opacity-0'}`)}<span class="min-w-0 truncate">${title}</span>${count ? `<span class="shrink-0 tabular-nums text-content/30">${count}</span>` : ''}${words ? `<span class="shrink-0 text-content/35">${words}</span>` : ''}${folded && mark ? `<span class="ml-0.5 flex shrink-0 items-center">${mark}</span>` : ''}</button></h2><span class="flex shrink-0 items-center gap-0.5 ${hover ? '' : 'opacity-0'}">${tools}</span></div>`;
  const section = (h, rows, folded = false) => `<section class="mb-2 shrink-0">${h}${folded ? '' : `<div class="flex flex-col gap-px px-2">${rows}</div>`}</section>`;

  // web/sidebar/Sidebar.tsx AgentRailRow (ACH-D66): avatar, name, one 24px slot at the right.
  const agentRow = (a, { selected = false, away = false, indent = false } = {}) =>
    `<div class="group relative"><button type="button" data-agent-row ${selected ? 'aria-current="page"' : ''} class="flex h-[30px] w-full min-w-0 items-center gap-2 rounded-md ${indent ? 'pl-6 pr-2' : 'px-2'} text-left transition-colors duration-150 ${selected ? 'bg-selection-strong text-content' : away ? 'text-content/35 hover:bg-content/5' : 'text-content/65 hover:bg-content/5 hover:text-content'}">${avatar(a.name, `size-5 ${away ? 'opacity-45' : ''}`)}<span class="min-w-0 flex-1 truncate text-sm leading-tight ${a.unread && !away ? 'font-semibold text-content' : 'font-normal'}">${a.name}</span><span class="flex h-5 w-6 shrink-0 items-center justify-end leading-none">${away ? '' : a.needs ? needsDot : a.working ? spinner : `<span class="text-[11px] tabular-nums text-content/40">${a.ago}</span>`}</span></button></div>`;
  const channelRow = c => `<div class="group relative"><button type="button" class="flex h-[30px] w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-content/65 transition-colors duration-150 hover:bg-content/5 hover:text-content"><span aria-hidden class="grid size-4 shrink-0 place-items-center text-[14px] leading-none opacity-70">#</span><span class="min-w-0 flex-1 truncate text-sm leading-tight ${c.unread ? 'font-semibold text-content' : 'font-medium'}">${c.name}</span><span class="flex h-5 w-6 shrink-0 items-center justify-end">${c.working ? spinner : c.unread ? unreadDot : ''}</span></button></div>`;
  const stack = names => names.length ? `<span class="flex items-center">${names.slice(0, 3).map((n, i) => `<span class="${i ? '-ml-1' : ''}">${avatar(n, 'size-4')}</span>`).join('')}</span>` : '';
  const projectRow = p => `<div class="group relative"><button type="button" class="flex h-[30px] w-full min-w-0 items-center gap-2 rounded-md px-2 text-left transition-colors duration-150 ${p.selected ? 'text-content hover:bg-content/5' : p.agents.length ? 'text-content/65 hover:bg-content/5 hover:text-content' : 'text-content/45 hover:bg-content/5'}">${icon(p.selected ? 'FolderOpen' : 'Folder')}<span class="min-w-0 flex-1 truncate text-sm leading-tight ${p.agents.length ? 'font-medium' : 'font-normal'}">${p.name}</span><span class="flex shrink-0 items-center gap-1.5">${p.working ? spinner : ''}${stack(p.agents)}</span></button></div>`;

  // A machine inside Machines: its own one-line header (the same chevron and quiet count), its agents
  // nested under it at the agent rows' own height. Offline is a quiet word, never a mark (ACH-D99).
  const machineBlock = (m, { folded = false, selected = '' } = {}) => {
    const away = m.state !== 'connected';
    const head = `<div class="group relative"><button type="button" aria-expanded="${!folded}" title="${m.from}" class="flex h-[30px] w-full min-w-0 items-center gap-2 rounded-md px-2 text-left transition-colors duration-150 ${away ? 'text-content/40' : 'text-content/70'} hover:bg-content/5 hover:text-content">${icon('Computer', `size-4 shrink-0 ${away ? 'opacity-45' : 'opacity-70'}`)}<span class="min-w-0 flex-1 truncate text-sm font-medium leading-tight">${m.name}</span>${away ? '<span class="shrink-0 text-[11px] text-content/35">offline</span>' : ''}<span class="flex shrink-0 items-center gap-1">${folded && !away ? summary(m.agents) : ''}<span class="tabular-nums text-[11px] text-content/30">${m.agents.length}</span>${icon(folded ? 'ChevronRight' : 'ChevronDown', 'size-2.5 shrink-0 opacity-50')}</span></button></div>`;
    return head + (folded ? '' : m.agents.map(a => agentRow(a, { away, indent: true, selected: a.name === selected })).join(''));
  };
  const machinesRows = ({ folded = {}, selected = '' } = {}) => MACHINES.map(m => machineBlock(m, { folded: folded[m.name], selected })).join('');
  const allRemote = MACHINES.flatMap(m => m.state === 'connected' ? m.agents : []);

  // ---------------------------------------------------------------------------- the window
  const railAction = (lead, label, end = '') => `<button type="button" class="relative flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-content/75 transition-colors duration-150 hover:bg-content/10 hover:text-content">${lead}<span class="min-w-0 flex-1 truncate text-sm font-medium leading-tight">${label}</span>${end}</button>`;
  const brand = `<div class="flex h-10 shrink-0 items-center gap-2 pl-3.5 pr-1.5"><span class="flex min-w-0 flex-1 items-center gap-2">${A.brand.replace('CLASS', 'class="avatar shrink-0 select-none size-4"')}<span class="min-w-0 truncate text-[13px] font-semibold text-content/85">PodCode</span></span></div>`;
  const top = `<div class="flex shrink-0 items-center gap-1.5 px-2 pb-2 pt-0.5"><button type="button" class="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-lg bg-content/[0.09] px-2.5 text-left text-[13px] font-medium text-content">${icon('Plus')}<span class="min-w-0 flex-1 truncate">New agent</span></button><button type="button" aria-label="Search" class="grid size-[30px] shrink-0 place-items-center rounded-lg text-content/70">${icon('Search', 'size-4')}</button></div>`
    + `<div class="flex shrink-0 flex-col gap-px px-2 pb-2">${railAction(icon('MessageMultiple'), 'Comms')}${railAction(icon('CircleDashed'), 'Issues', '<span class="shrink-0 text-[11px] tabular-nums text-content/40">3</span>')}${railAction(icon('GitPullRequest'), 'Pull requests')}${railAction(avatar('SuperAgent', 'size-4'), 'SuperAgent')}</div>`;
  const foot = `<div class="flex shrink-0 items-center gap-0.5 px-2 pb-2 pt-1.5"><button type="button" class="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-[13px] font-medium text-content/70">${icon('StickyNote')}<span class="min-w-0 flex-1 truncate">About you</span></button><button type="button" aria-label="Settings" class="grid size-[30px] shrink-0 place-items-center rounded-md text-content/45">${icon('Settings', 'size-3.5')}</button><button type="button" aria-label="Collapse navigation" class="grid size-[30px] shrink-0 place-items-center rounded-md text-content/45">${icon('PanelLeft', 'size-3.5')}</button></div>`;
  const nav = (lists, { extra = '' } = {}) => `<nav aria-label="PodCode" style="width:240px" class="sidebar-glass relative flex shrink-0 flex-col border-r border-stroke font-sans">${brand}${top}${extra}<div class="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-none pb-2">${lists}</div>${foot}</nav>`;
  const win = n => `<div class="win relative flex overflow-hidden rounded-xl border border-stroke bg-background-base text-content" style="width:560px;height:1180px">${n}<div class="flex min-w-0 flex-1 items-center justify-center text-[12px] text-content/30">Workspace</div></div>`;

  // ---------------------------------------------------------------------------- the four sections, per option
  const add = label => ghost('Plus', label);
  const expandBtn = t => ghost('Maximize2', `Show only ${t}`);
  const backBtn = ghost('Minimize2', 'Show all sections', true);
  const SECTIONS = {
    Channels: { count: CHANNELS.length, rows: () => CHANNELS.map(channelRow).join(''), mark: unreadDot, addLabel: 'New channel' },
    Agents: { count: LOCAL.length, rows: (o = {}) => LOCAL.slice(0, o.limit ?? 99).map(a => agentRow(a, { selected: a.name === 'Cy' })).join(''), mark: summary(LOCAL), addLabel: 'New agent' },
    Projects: { count: PROJECTS.length, rows: (o = {}) => PROJECTS.slice(0, o.limit ?? 99).map(projectRow).join(''), mark: spinner, addLabel: 'Add project' },
    Machines: { count: MACHINES.length, rows: o => machinesRows(o), mark: summary(allRemote), addLabel: 'Add a machine' },
  };
  const ORDER = ['Channels', 'Agents', 'Projects', 'Machines'];

  // Option A: fold and focus. The header's chevron folds a section; the expand button at its end (on
  // hover, beside +) gives the section the whole list area, and the others fold to their headers at
  // the foot of the list. The same button, now "show all", brings them back.
  const optionA = ({ folded = [], full = null, hover = null, machines = {} } = {}) => {
    if (full) {
      const s = SECTIONS[full];
      const main = section(header({ title: full, count: s.count, tools: add(s.addLabel) + backBtn, hover: true }), s.rows({ ...machines }));
      const rest = ORDER.filter(t => t !== full).map(t => section(header({ title: t, count: SECTIONS[t].count, folded: true, mark: SECTIONS[t].mark, tools: add(SECTIONS[t].addLabel) + expandBtn(t) }), '', true)).join('');
      return nav(`<div class="min-h-0 flex-1">${main}</div><div class="mt-auto border-t border-content/5 pt-1.5 [&_section]:mb-0">${rest}</div>`);
    }
    return nav(ORDER.map(t => {
      const s = SECTIONS[t]; const f = folded.includes(t);
      return section(header({ title: t, count: s.count, folded: f, mark: s.mark, tools: add(s.addLabel) + expandBtn(t), hover: hover === t }), s.rows({ ...machines }), f);
    }).join(''));
  };

  // Option B: a segmented switch under Comms. "All" is every section, each folding on its own; a
  // segment gives that one list the whole sidebar. Its icons are the sections' own row icons.
  const segIcon = { All: icon('PanelLeft', 'size-3.5'), Channels: '<span class="text-[13px] leading-none">#</span>', Agents: icon('Bot', 'size-3.5'), Projects: icon('Folder', 'size-3.5'), Machines: icon('Computer', 'size-3.5') };
  const segmented = on => `<div class="px-2 pb-2"><div role="radiogroup" aria-label="Sidebar sections" class="grid w-full gap-0.5 rounded-md border border-content/10 p-0.5 text-[12px]" style="grid-template-columns: repeat(5, minmax(0, 1fr))">${['All', ...ORDER].map(k => `<button type="button" role="radio" aria-checked="${k === on}" title="${k === 'All' ? 'All sections' : `Only ${k.toLowerCase()}`}" class="grid h-6 min-w-0 place-items-center rounded-[5px] ${k === on ? 'segmented-active bg-selection text-content' : 'text-content/50 hover:bg-content/5 hover:text-content'}">${segIcon[k]}</button>`).join('')}</div></div>`;
  const optionB = ({ folded = [], on = 'All', machines = {} } = {}) => {
    if (on !== 'All') {
      const s = SECTIONS[on];
      return nav(section(header({ title: on, count: s.count, tools: add(s.addLabel), hover: true, lead: ' ' }), s.rows({ ...machines })), { extra: segmented(on) });
    }
    return nav(ORDER.map(t => {
      const s = SECTIONS[t]; const f = folded.includes(t);
      return section(header({ title: t, count: s.count, folded: f, mark: s.mark, tools: add(s.addLabel) }), s.rows({ ...machines }), f);
    }).join(''), { extra: segmented(on) });
  };

  // Option C: preview and drill in. Each section shows its first rows and a quiet "Show all 8" row;
  // that row, or the title, opens the section as the whole sidebar under a back row.
  const PREVIEW = 4;
  const showAll = (t, n) => `<button type="button" class="flex h-[26px] w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-content/45 transition-colors duration-150 hover:bg-content/5 hover:text-content"><span class="grid size-5 shrink-0 place-items-center">${icon('ChevronRight', 'size-3 opacity-60')}</span><span>Show all ${n}</span></button>`;
  const optionC = ({ folded = [], drill = null, machines = {} } = {}) => {
    if (drill) {
      const s = SECTIONS[drill];
      const back = `<div class="flex items-center gap-1 px-2 pb-1.5 pt-1"><button type="button" class="flex h-[30px] min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-content/70 transition-colors duration-150 hover:bg-content/5 hover:text-content">${icon('ArrowLeft', 'size-4 shrink-0 opacity-70')}<span class="min-w-0 flex-1 truncate text-sm font-medium">${drill}</span><span class="tabular-nums text-[11px] text-content/30">${s.count}</span></button>${add(s.addLabel)}</div>`;
      return nav(`${back}<div class="flex flex-col gap-px px-2">${s.rows({ ...machines })}</div>`);
    }
    return nav(ORDER.map(t => {
      const s = SECTIONS[t]; const f = folded.includes(t);
      const long = t === 'Agents' || t === 'Projects';
      const rows = long ? s.rows({ limit: PREVIEW }) + (s.count > PREVIEW ? showAll(t, s.count) : '') : s.rows({ ...machines });
      return section(header({ title: t, count: s.count, folded: f, mark: s.mark, tools: add(s.addLabel) }), rows, f);
    }).join(''));
  };

  // ---------------------------------------------------------------------------- screens
  const SCREENS = [
    { id: 'a1-overview', option: 'A', title: 'A · Fold and focus: every section open', note: 'Four peer sections in order. Hovering Agents shows its + and the expand button (the same quiet ghost button). Machines: Mac mini connected with Dee working; Studio offline, dimmed, a quiet word.', html: () => win(optionA({ hover: 'Agents' })) },
    { id: 'a2-folded', option: 'A', title: 'A · Sections folded', note: 'Channels and Projects folded to their headers; a folded header keeps its count and the one mark that matters (needs you, working, unread). The Mac mini is folded inside Machines and still says Dee is working.', html: () => win(optionA({ folded: ['Channels', 'Projects'], machines: { folded: { 'Mac mini': true } } })) },
    { id: 'a3-full', option: 'A', title: 'A · Agents expanded to the full sidebar', note: 'Agents takes the list area; the other three fold to their headers at the foot. The button that expanded it now reads "show all sections" and brings the layout back.', html: () => win(optionA({ full: 'Agents' })) },
    { id: 'a4-machines', option: 'A', title: 'A · Machines expanded to the full sidebar', note: 'Each machine is a one-line row with its own chevron: Mac mini open with its four agents (Dee working, selected), Studio offline and folded.', html: () => win(optionA({ full: 'Machines', machines: { folded: { Studio: true }, selected: 'Dee' } })) },
    { id: 'b1-overview', option: 'B', title: 'B · Segmented switch: All', note: 'A segmented switch under Comms: All, Channels, Agents, Projects, Machines, as the sections’ own icons. "All" shows every section, each folding on its own.', html: () => win(optionB({})) },
    { id: 'b2-folded', option: 'B', title: 'B · All, sections folded', note: 'Same fold behaviour as A, with the switch always in view.', html: () => win(optionB({ folded: ['Channels', 'Projects'], machines: { folded: { 'Mac mini': true } } })) },
    { id: 'b3-full', option: 'B', title: 'B · Agents segment', note: 'One click on the Agents segment: the list has the whole sidebar. "All" brings the sections back.', html: () => win(optionB({ on: 'Agents' })) },
    { id: 'b4-machines', option: 'B', title: 'B · Machines segment', note: 'Mac mini open (Dee working, selected), Studio offline and folded.', html: () => win(optionB({ on: 'Machines', machines: { folded: { Studio: true }, selected: 'Dee' } })) },
    { id: 'c1-overview', option: 'C', title: 'C · Preview and drill in', note: 'Long sections show their first four rows and a quiet "Show all 8" row; short ones show everything.', html: () => win(optionC({})) },
    { id: 'c2-folded', option: 'C', title: 'C · Sections folded', note: 'Folding works as in A and B.', html: () => win(optionC({ folded: ['Channels', 'Projects'], machines: { folded: { 'Mac mini': true } } })) },
    { id: 'c3-full', option: 'C', title: 'C · Agents drilled in', note: 'The section replaces the sidebar’s lists under a back row ("← Agents 8"); back returns to the overview.', html: () => win(optionC({ drill: 'Agents' })) },
    { id: 'c4-machines', option: 'C', title: 'C · Machines drilled in', note: 'Mac mini open (Dee working, selected), Studio offline and folded.', html: () => win(optionC({ drill: 'Machines', machines: { folded: { Studio: true }, selected: 'Dee' } })) },
  ];

  const root = document.getElementById('screens');
  root.innerHTML = SCREENS.map((s, i) => `<section id="s-${s.id}" class="screen mt-10 inline-block w-[600px] align-top"><div class="mb-1 text-[11px] font-medium text-content/40">${String(i + 1).padStart(2, '0')} &middot; Option ${s.option}</div><h2 class="text-[15px] font-semibold text-content">${s.title}</h2><p class="mb-3 mt-1 max-w-[560px] text-[12.5px] leading-relaxed text-content/55">${s.note}</p><div class="stage">${s.html()}</div></section>`).join('');
  window.SCREENS = SCREENS.map(s => ({ id: s.id, title: s.title }));
})();
