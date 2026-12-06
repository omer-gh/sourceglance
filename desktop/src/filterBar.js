// The filter bar above a Tasks list, as on Ubuntu (src/window/pages/filterBar.js): a button per
// kind of filter (Kind, Accounts, Labels, Assignee), each a check list with counts, then what's
// checked as chips on a row of their own, each with × to remove it, and Clear filters. All
// Tasks shows all four; Issues and Pull requests show Labels and Assignee; Project Boards shows
// Assignee. Assignee starts as your accounts (defaultTaskFilters()); it also offers Unassigned
// and the rest of the team, and Clear filters shows everyone's.
import {UNASSIGNED, defaultTaskFilters, taskFilterGroups, toggleTaskFilter} from '@shared/model.js';

import {ICONS, element, iconNode} from './views.js';

const TYPE_TITLES = {kind: 'Kind', account: 'Accounts', label: 'Labels', assignee: 'Assignee'};
const CHIP_TYPES = {kind: 'Kind', account: 'Account', label: 'Label', assignee: 'Assignee'};
const TYPE_TIPS = {
    kind: 'Show issues, pull requests or project drafts',
    account: 'Show what one of your accounts has',
    label: 'Show items with a label',
    assignee: 'Show items assigned to you, someone else, or no one',
};
const TYPE_ICONS = {kind: ICONS.tasks, account: ICONS.assignees, label: ICONS.label, assignee: ICONS.assignees};
const KIND_TITLES = {issue: 'Issues', pr: 'Pull requests', draft: 'Project Boards'};

/** What an option or chip says: the kind's name, "Unassigned", "@alice", or "@me (you)". */
function optionTitle(type, value, mine) {
    if (type === 'kind')
        return KIND_TITLES[value];
    if (type !== 'assignee')
        return null;
    if (value === UNASSIGNED)
        return 'Unassigned';
    return mine ? `@${value} (you)` : `@${value}`;
}

export class FilterBar {
    /** `types` are the buttons, in order; `onChange` runs after the filters change. */
    constructor({types, onChange}) {
        this._types = types;
        this._onChange = onChange;
        // Active filters, in the order added: [{type, value, title}]. Until you change them,
        // they follow your accounts (the default: what's assigned to you).
        this.filters = [];
        this._touched = false;
        this._open = null;

        this._menus = {};
        const buttons = types.map(type => {
            const count = element('span', {className: 'filter-count', attrs: {hidden: ''}});
            const button = element('button', {className: 'flat filter-button', attrs: {'type': 'button', 'title': TYPE_TIPS[type],
                'aria-haspopup': 'true', 'aria-expanded': 'false'}}, [element('span', {text: TYPE_TITLES[type]}), count, iconNode(ICONS.chevron)]);
            const list = element('div', {className: 'filter-menu', attrs: {'role': 'group', 'aria-label': TYPE_TITLES[type], 'hidden': ''}});
            button.addEventListener('click', () => this._toggle(type));
            this._menus[type] = {button, count, list};
            return element('span', {className: 'menu-anchor'}, [button, list]);
        });
        this._chips = element('div', {className: 'chips'});
        const clear = element('button', {className: 'flat clear-filters', text: 'Clear filters', attrs: {type: 'button'}});
        clear.addEventListener('click', () => this._set([]));
        this._chipRow = element('div', {className: 'chip-row', attrs: {hidden: ''}}, [this._chips, clear]);
        this.widget = element('div', {className: 'filter-bar'}, [element('div', {className: 'filter-buttons'}, buttons), this._chipRow]);

        // A click elsewhere closes the open check list.
        document.addEventListener('mousedown', event => {
            if (this._open && !this._menus[this._open].list.parentElement.contains(event.target))
                this._close();
        });
        this.widget.addEventListener('keydown', event => {
            if (event.key === 'Escape' && this._open) {
                const {button} = this._menus[this._open];
                this._close();
                button.focus();
            }
        });
    }

    /** Whether the filters are still the default (your accounts), not changed by you. */
    get isDefault() {
        return !this._touched;
    }

    /**
     * Refreshes the check lists and chips for `tasks` (allTasks() in model.js, or items and
     * drafts wrapped the same way). Filters whose choice is gone (an account signed out, a
     * label no item has any more) are dropped.
     */
    update(tasks, sources) {
        if (!this._touched)
            this.filters = defaultTaskFilters(sources).filter(filter => this._types.includes(filter.type));
        const groups = taskFilterGroups(tasks, sources, this.filters);
        this._groups = groups;
        this.filters = this.filters.filter(filter => groups[filter.type]?.some(option => option.value === filter.value))
            .map(filter => {
                const option = groups[filter.type].find(other => other.value === filter.value);
                return {...filter, title: optionTitle(filter.type, filter.value, option.mine) ?? option.title ?? filter.title};
            });

        this._chips.replaceChildren(...this.filters.map(filter => {
            const remove = element('button', {className: 'flat chip-remove', attrs: {'type': 'button', 'title': 'Remove this filter',
                'aria-label': `Remove the filter ${filter.title}`}}, [iconNode(ICONS.close)]);
            remove.addEventListener('click', () => this._set(this.filters.filter(other => other !== filter)));
            return element('span', {className: 'chip', attrs: {title: `${CHIP_TYPES[filter.type]}: ${filter.title}`}}, [
                iconNode(TYPE_ICONS[filter.type]), element('span', {className: 'chip-value', text: filter.title}), remove]);
        }));
        this._chipRow.hidden = this.filters.length === 0;

        for (const type of this._types) {
            const {button, count} = this._menus[type];
            const checked = groups[type].filter(option => option.active).length;
            count.textContent = String(checked);
            count.hidden = checked === 0;
            button.disabled = groups[type].length === 0;
        }
        if (this._open)
            this._fill(this._open);
    }

    _fill(type) {
        const {list} = this._menus[type];
        list.replaceChildren(...this._groups[type].map(option => {
            const title = optionTitle(type, option.value, option.mine) ?? option.title;
            const check = element('input', {attrs: {type: 'checkbox'}});
            check.checked = option.active;
            // The list stays open for more checks.
            check.addEventListener('change', () => this._set(toggleTaskFilter(this.filters, {type, value: option.value, title})));
            return element('label', {className: 'filter-option'}, [check, element('span', {className: 'name', text: title}),
                element('span', {className: 'hint', text: String(option.count)})]);
        }));
    }

    _toggle(type) {
        const wasOpen = this._open === type;
        this._close();
        if (wasOpen)
            return;
        this._open = type;
        this._fill(type);
        const {button, list} = this._menus[type];
        list.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        list.querySelector('input')?.focus();
    }

    _close() {
        if (!this._open)
            return;
        const {button, list} = this._menus[this._open];
        list.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        this._open = null;
    }

    _set(filters) {
        this._touched = true;
        this.filters = filters;
        this._onChange();
    }
}
