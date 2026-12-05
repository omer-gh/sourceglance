// One desktop card (its window is card.html?id=…), drawn like an Ubuntu widget
// (src/lib/widgets.js): a header to drag it by, with the list's count; the list, as many rows as
// fit; and when it was last updated. It shows what the popover's Store loads, and clicking a row
// opens it in the browser.
import {GITHUB_COM} from '@shared/accounts.js';
import {
    WIDGET_IDS,
    customWidgetItems,
    isDoneStatus,
    itemRef,
    listBadge,
    parseCustomWidgets,
    relativeTime,
    searchPageUrl,
    truncate,
} from '@shared/model.js';

import {Settings, cardDragStarted, openLink, openMain} from './platform/tauri.js';
import {Store} from './store.js';
import {ICONS, element, iconNode} from './views.js';

const $ = name => document.getElementById(name);
const id = new URLSearchParams(location.search).get('id') ?? '';

const TITLES = {summary: 'Source Glance', issues: 'Issues', prs: 'Pull requests', boards: 'Project Boards'};
const CARD_ICONS = {summary: ICONS.app, issues: ICONS.issue, prs: ICONS.pr, boards: ICONS.boards};
// A custom card's icon (WIDGET_ICONS in model.js).
const CUSTOM_ICONS = {app: ICONS.app, issue: ICONS.issue, pr: ICONS.pr, merge: ICONS.prMerged,
    closed: ICONS.issueClosed, boards: ICONS.boards, label: ICONS.label, code: ICONS.code};
// A row's height and the rest of a card (header, footer), as on Ubuntu, to work out how many
// rows fit.
const ROW_HEIGHT = 28;
const CARD_CHROME = 64;

const settings = await new Settings().load();
const store = new Store(settings, {follow: true});

function open(url) {
    openLink(url).catch(e => console.warn('sourceglance: link refused', e));
}

function updatedText(state) {
    if (state.status === 'signed-out')
        return 'Not signed in';
    if (!state.updatedAt)
        return 'Loading…';
    const {unit, value} = relativeTime(state.updatedAt);
    if (unit === 'now')
        return 'Updated just now';
    if (unit === 'minute')
        return `Updated ${value} min ago`;
    return `Updated ${value} ${unit}${value === 1 ? '' : 's'} ago`;
}

class Card {
    constructor(def) {
        this.def = def;
        this.rows = [];
    }

    get maxRows() {
        return Math.max(1, Math.floor((window.innerHeight - CARD_CHROME) / ROW_HEIGHT) - 1);
    }

    row({icon = null, text, detail = '', onClick = null}) {
        const children = [iconNode(icon), element('span', {className: 'text', text})];
        if (detail)
            children.push(element('span', {className: 'detail', text: detail}));
        const row = onClick
            ? element('button', {className: 'row', attrs: {type: 'button', title: text}}, children)
            : element('div', {className: 'row'}, children);
        row.addEventListener('click', () => onClick?.());
        this.rows.push(row);
    }

    message(text) {
        this.rows.push(element('p', {className: 'message', text}));
    }

    // "N more…": opens the list in the window.
    more(count, page) {
        this.row({icon: ICONS.more, text: `${count} more in the Source Glance window`, onClick: () => openMain(page)});
    }

    render(state) {
        this.rows = [];
        const signedIn = state.status === 'ready' || state.status === 'error';
        $('count').textContent = id === 'summary' || this.def ? '' : listBadge(id, state);
        $('footer').textContent = updatedText(state);
        if (!signedIn)
            this.message(state.status === 'signed-out' ? 'Sign in from the Source Glance menu.' : 'Loading…');
        else if (this.def)
            this.custom(state);
        else if (id === 'summary')
            this.summary(state);
        else if (id === 'boards')
            this.boards(state);
        else
            this.items(state);
        $('body').replaceChildren(...this.rows);
    }

    summary(state) {
        // The rows link to github.com's search pages when a github.com account is signed in.
        const repos = settings.get('repositories', []) ?? [];
        const dotCom = state.sources.some(src => src.account.base === GITHUB_COM && src.updatedAt);
        const github = page => (dotCom ? () => open(page) : null);
        this.row({icon: ICONS.issue, text: 'Issues', detail: listBadge('issues', state),
            onClick: github(searchPageUrl('issue', repos))});
        this.row({icon: ICONS.pr, text: 'Pull requests', detail: listBadge('prs', state),
            onClick: github('https://github.com/pulls')});
        this.row({icon: ICONS.boards, text: 'Project drafts', detail: listBadge('boards', state) || '–'});
        // Every account's closed counts, added up.
        const sum = key => {
            const known = state.sources.map(src => src.closedCounts?.[key]).filter(n => Number.isInteger(n));
            return known.length ? String(known.reduce((a, b) => a + b, 0)) : '–';
        };
        this.row({icon: ICONS.issueClosed, text: 'Closed issues still assigned', detail: sum('issues'),
            onClick: github(searchPageUrl('issue-closed', repos))});
        this.row({icon: ICONS.prMerged, text: 'Merged or closed PRs still assigned', detail: sum('prs'),
            onClick: github(searchPageUrl('pr-closed', repos))});
    }

    items(state) {
        const pr = id === 'prs';
        const several = state.sources.length > 1;
        const titles = new Map(state.sources.map(src => [src.account.id, src.title]));
        const items = state.sources.flatMap(src => (pr ? src.prGroups : src.groups).flatMap(group => group.issues));
        if (items.length === 0) {
            this.message(pr ? 'No open pull requests for you' : 'No open issues assigned to you');
            return;
        }
        const max = this.maxRows;
        for (const item of items.slice(0, max)) {
            this.row({icon: pr ? ICONS.pr : ICONS.issue, text: `${itemRef(item)}  ${truncate(item.title, 80)}`,
                // With several accounts, say whose it is (e.g. "GitLab · @bob").
                detail: [several ? truncate(titles.get(item.accountId) ?? '', 24) : '', pr && item.reason === 'review' ? 'review' : '']
                    .filter(Boolean).join(' · '),
                onClick: item.url ? () => open(item.url) : null});
        }
        if (items.length > max)
            this.more(items.length - max, id);
    }

    custom(state) {
        const found = customWidgetItems(this.def, state);
        $('count').textContent = String(found.length);
        if (found.length === 0) {
            this.message('Nothing matches this widget’s filters');
            return;
        }
        const max = this.maxRows;
        for (const entry of found.slice(0, max)) {
            if (this.def.kind === 'boards') {
                const {board, draft} = entry;
                this.row({icon: ICONS.draft, text: truncate(draft.title || 'Untitled draft', 80),
                    detail: draft.status ?? 'No status', onClick: board.url ? () => open(board.url) : null});
            } else {
                const pr = this.def.kind === 'prs';
                this.row({icon: pr ? ICONS.pr : ICONS.issue, text: `${itemRef(entry)}  ${truncate(entry.title, 80)}`,
                    detail: pr && entry.reason === 'review' ? 'review' : '',
                    onClick: entry.url ? () => open(entry.url) : null});
            }
        }
        if (found.length > max)
            this.more(found.length - max, this.def.kind);
    }

    boards(state) {
        const sources = state.sources.filter(src => src.platform === 'github' && src.updatedAt);
        if (sources.length === 0 || sources.every(src => src.boardsError)) {
            this.message('Can’t read your project boards.');
            return;
        }
        if (sources.some(src => src.boards === null && !src.boardsError)) {
            this.message('Loading project boards…');
            return;
        }
        const drafts = sources.flatMap(src => (src.boards ?? []).flatMap(board => board.drafts.map(draft => ({board, draft}))));
        if (drafts.length === 0) {
            this.message('No draft items on your project boards');
            return;
        }
        const max = this.maxRows;
        for (const {board, draft} of drafts.slice(0, max)) {
            this.row({icon: isDoneStatus(draft.status) ? ICONS.issueClosed : ICONS.draft,
                text: truncate(draft.title || 'Untitled draft', 80), detail: draft.status ?? 'No status',
                onClick: board.url ? () => open(board.url) : null});
        }
        if (drafts.length > max)
            this.more(drafts.length - max, 'boards');
    }
}

let card = null;

/** Sets the card up from the settings: its title, icon and opacity. */
function setUp() {
    const def = parseCustomWidgets(settings.get('custom-widgets', [])).find(other => other.id === id) ?? null;
    if (!def && !WIDGET_IDS.includes(id)) {
        $('card').hidden = true;
        card = null;
        return;
    }
    card = new Card(def);
    $('title').textContent = def?.name ?? TITLES[id];
    const icon = def ? CUSTOM_ICONS[def.icon] : CARD_ICONS[id];
    $('icon').style.maskImage = `url("${icon}")`;
    $('icon').style.webkitMaskImage = `url("${icon}")`;
    $('card').setAttribute('aria-label', $('title').textContent);
    applyOpacity();
    $('card').hidden = false;
    card.render(store.state);
}

function applyOpacity() {
    const own = (settings.get('widget-opacities', {}) ?? {})[id];
    $('card').style.opacity = String((own ?? settings.get('widget-opacity', 92)) / 100);
}

// Pressing the header may start a drag (data-tauri-drag-region); Rust saves where it ends.
$('header').addEventListener('mousedown', event => {
    if (event.button === 0)
        cardDragStarted(id).catch(() => {});
});

settings.connect(key => {
    if (key === 'custom-widgets')
        setUp();
    else if (key === 'widget-opacity' || key === 'widget-opacities')
        applyOpacity();
});
store.connect(state => card?.render(state));
// A new size shows more or fewer rows.
window.addEventListener('resize', () => card?.render(store.state));
// "Updated N min ago" moves on.
setInterval(() => {
    $('footer').textContent = updatedText(store.state);
}, 60 * 1000);

setUp();
await store.start();
