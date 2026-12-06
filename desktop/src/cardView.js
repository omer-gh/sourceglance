// What a card shows, the same on the desktop (card.js) and in the window's Glance → Widgets
// (widgetsPage.js), like Ubuntu's lib/widgets.js and window/pages/widgetCanvas.js: the list's
// count, as many rows as fit with "N more" after them, and when it was last updated. Clicking a
// row opens it in the browser.
import {GITHUB_COM} from '@shared/accounts.js';
import {
    customWidgetItems,
    isDoneStatus,
    itemRef,
    listBadge,
    relativeTime,
    searchPageUrl,
    truncate,
} from '@shared/model.js';

import {openLink, openMain} from './platform/tauri.js';
import {ICONS, element, iconNode} from './views.js';

// A custom card's icon (WIDGET_ICONS in model.js).
export const CUSTOM_ICONS = {app: ICONS.app, issue: ICONS.issue, pr: ICONS.pr, merge: ICONS.prMerged,
    closed: ICONS.issueClosed, boards: ICONS.boards, label: ICONS.label, code: ICONS.code};

const INFO = {
    summary: {title: 'Summary', icon: ICONS.app, subtitle: 'All counts, including closed and merged items still assigned to you'},
    issues: {title: 'Issues', icon: ICONS.issue, subtitle: 'Open issues assigned to you'},
    prs: {title: 'Pull requests', icon: ICONS.pr, subtitle: 'Assigned to you or awaiting your review'},
    boards: {title: 'Project Boards', icon: ICONS.boards, subtitle: 'Draft items on your project boards'},
};

/** A card's {title, icon, subtitle}; `def` is the custom card with this id, if it is one. */
export function cardInfo(id, def = null) {
    if (def) {
        const kind = {issues: 'Issues', prs: 'Pull requests', boards: 'Project drafts'}[def.kind];
        return {title: def.name, icon: CUSTOM_ICONS[def.icon] ?? ICONS.app, subtitle: kind};
    }
    return INFO[id] ?? INFO.summary;
}

/** A card's header title: the Summary card is called Source Glance, as on Ubuntu. */
export function cardTitle(id, def = null) {
    return id === 'summary' && !def ? 'Source Glance' : cardInfo(id, def).title;
}

export function updatedText(state) {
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

function open(url) {
    openLink(url).catch(e => console.warn('sourceglance: link refused', e));
}

export class CardView {
    /**
     * `count`, `body` and `footer` are the card's elements to fill; `maxRows()` says how many
     * list rows fit; `repos()` gives the watched repositories (for the Summary card's links).
     */
    constructor({id, def = null, count, body, footer, maxRows, repos}) {
        this.id = id;
        this.def = def;
        this._count = count;
        this._body = body;
        this._footer = footer;
        this._maxRows = maxRows;
        this._repos = repos;
        this._rows = [];
    }

    _row({icon = null, text, detail = '', onClick = null}) {
        const children = [iconNode(icon), element('span', {className: 'text', text})];
        if (detail)
            children.push(element('span', {className: 'detail', text: detail}));
        const row = onClick
            ? element('button', {className: 'row', attrs: {type: 'button', title: text}}, children)
            : element('div', {className: 'row'}, children);
        row.addEventListener('click', () => onClick?.());
        this._rows.push(row);
    }

    _message(text) {
        this._rows.push(element('p', {className: 'message', text}));
    }

    // "N more…": opens the list in the window.
    _more(count, page) {
        this._row({icon: ICONS.more, text: `${count} more in the Source Glance window`, onClick: () => openMain(page)});
    }

    render(state) {
        this._rows = [];
        const signedIn = state.status === 'ready' || state.status === 'error';
        this._count.textContent = this.id === 'summary' || this.def ? '' : listBadge(this.id, state);
        this._footer.textContent = updatedText(state);
        if (!signedIn)
            this._message(state.status === 'signed-out' ? 'Sign in from the Source Glance menu.' : 'Loading…');
        else if (this.def)
            this._custom(state);
        else if (this.id === 'summary')
            this._summary(state);
        else if (this.id === 'boards')
            this._boards(state);
        else
            this._items(state);
        this._body.replaceChildren(...this._rows);
    }

    /** Only "Updated N min ago", which moves on by itself. */
    renderFooter(state) {
        this._footer.textContent = updatedText(state);
    }

    _summary(state) {
        // The rows link to github.com's search pages when a github.com account is signed in.
        const repos = this._repos();
        const dotCom = state.sources.some(src => src.account.base === GITHUB_COM && src.updatedAt);
        const github = page => (dotCom ? () => open(page) : null);
        this._row({icon: ICONS.issue, text: 'Issues', detail: listBadge('issues', state),
            onClick: github(searchPageUrl('issue', repos))});
        this._row({icon: ICONS.pr, text: 'Pull requests', detail: listBadge('prs', state),
            onClick: github('https://github.com/pulls')});
        this._row({icon: ICONS.boards, text: 'Project drafts', detail: listBadge('boards', state) || '–'});
        // Every account's closed counts, added up.
        const sum = key => {
            const known = state.sources.map(src => src.closedCounts?.[key]).filter(n => Number.isInteger(n));
            return known.length ? String(known.reduce((a, b) => a + b, 0)) : '–';
        };
        this._row({icon: ICONS.issueClosed, text: 'Closed issues still assigned', detail: sum('issues'),
            onClick: github(searchPageUrl('issue-closed', repos))});
        this._row({icon: ICONS.prMerged, text: 'Merged or closed PRs still assigned', detail: sum('prs'),
            onClick: github(searchPageUrl('pr-closed', repos))});
    }

    _items(state) {
        const pr = this.id === 'prs';
        const several = state.sources.length > 1;
        const titles = new Map(state.sources.map(src => [src.account.id, src.title]));
        const items = state.sources.flatMap(src => (pr ? src.prGroups : src.groups).flatMap(group => group.issues));
        if (items.length === 0) {
            this._message(pr ? 'No open pull requests for you' : 'No open issues assigned to you');
            return;
        }
        const max = this._maxRows();
        for (const item of items.slice(0, max)) {
            this._row({icon: pr ? ICONS.pr : ICONS.issue, text: `${itemRef(item)}  ${truncate(item.title, 80)}`,
                // With several accounts, say whose it is (e.g. "GitLab · @bob").
                detail: [several ? truncate(titles.get(item.accountId) ?? '', 24) : '', pr && item.reason === 'review' ? 'review' : '']
                    .filter(Boolean).join(' · '),
                onClick: item.url ? () => open(item.url) : null});
        }
        if (items.length > max)
            this._more(items.length - max, this.id);
    }

    _custom(state) {
        const found = customWidgetItems(this.def, state);
        this._count.textContent = String(found.length);
        if (found.length === 0) {
            this._message('Nothing matches this widget’s filters');
            return;
        }
        const max = this._maxRows();
        for (const entry of found.slice(0, max)) {
            if (this.def.kind === 'boards') {
                const {board, draft} = entry;
                this._row({icon: ICONS.draft, text: truncate(draft.title || 'Untitled draft', 80),
                    detail: draft.status ?? 'No status', onClick: board.url ? () => open(board.url) : null});
            } else {
                const pr = this.def.kind === 'prs';
                this._row({icon: pr ? ICONS.pr : ICONS.issue, text: `${itemRef(entry)}  ${truncate(entry.title, 80)}`,
                    detail: pr && entry.reason === 'review' ? 'review' : '',
                    onClick: entry.url ? () => open(entry.url) : null});
            }
        }
        if (found.length > max)
            this._more(found.length - max, this.def.kind);
    }

    _boards(state) {
        const sources = state.sources.filter(src => src.platform === 'github' && src.updatedAt);
        if (sources.length === 0 || sources.every(src => src.boardsError)) {
            this._message('Can’t read your project boards.');
            return;
        }
        if (sources.some(src => src.boards === null && !src.boardsError)) {
            this._message('Loading project boards…');
            return;
        }
        const drafts = sources.flatMap(src => (src.boards ?? []).flatMap(board => board.drafts.map(draft => ({board, draft}))));
        if (drafts.length === 0) {
            this._message('No draft items on your project boards');
            return;
        }
        const max = this._maxRows();
        for (const {board, draft} of drafts.slice(0, max)) {
            this._row({icon: isDoneStatus(draft.status) ? ICONS.issueClosed : ICONS.draft,
                text: truncate(draft.title || 'Untitled draft', 80), detail: draft.status ?? 'No status',
                onClick: board.url ? () => open(board.url) : null});
        }
        if (drafts.length > max)
            this._more(drafts.length - max, 'boards');
    }
}
