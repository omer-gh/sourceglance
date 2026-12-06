// The macOS window, laid out like Ubuntu's (src/window/app.js): Glance (Widgets, System Tray),
// Tasks (All Tasks, Issues, Pull requests, Project Boards) and Settings (Accounts, Preferences,
// Startup, About), with search, Refresh and the Accounts card in the header. It uses the shared
// code in src/shared. Text from the API is set with textContent, never as HTML.
import {removeAccount, saveAccount} from '@shared/accountRegistry.js';
import {GITHUB_COM, GITLAB_COM, accountTitle} from '@shared/accounts.js';
import {AUTHOR_GITHUB, AUTHOR_NAME, REPO_URL} from '@lib/config.js';
import {
    TASK_FILTER_TYPES,
    allTasks,
    asTask,
    draftTarget,
    filterDraftsBy,
    filterGroupsBy,
    filterTasks,
    itemKey,
    itemMatches,
    itemRef,
    listBadge,
    normalizeGroupBy,
    organizationOf,
    searchTerms,
} from '@shared/model.js';
import {listen} from '@tauri-apps/api/event';

import {
    Settings,
    quitApp,
    openLink,
    secrets,
    setDockIcon,
    setStartAtLogin,
    startAtLogin,
    uninstall,
} from './platform/tauri.js';
import {AccessPanel} from './accessPanel.js';
import {Actions} from './actions.js';
import {BoardsList} from './boardsList.js';
import {DisplayNames} from './displayNames.js';
import {FilterBar} from './filterBar.js';
import {ProjectStore} from './projectStore.js';
import {Preview} from './preview.js';
import {ProjectsEditor} from './projectsEditor.js';
import {SignInWizard} from './signInWizard.js';
import {markdownEditor} from './markdownView.js';
import {Store} from './store.js';
import {UpdateButton} from './updates.js';
import {WatchList} from './watchList.js';
import {WidgetsPage} from './widgetsPage.js';
import {ICONS, element, errorText, groupsFor, iconNode, timeAgo, toolbarButtons} from './views.js';
import {commentRequests} from '@shared/requests.js';
import appIcon from '../../src/icons/sourceglance-app.svg';

const $ = id => document.getElementById(id);

// The sections and their pages, as in Ubuntu's sidebar. Glance's two entries are parts of one
// page; the Tasks pages share the list page.
const SECTIONS = {
    glance: {title: 'Glance', pages: [
        {id: 'widgets', title: 'Widgets', icon: 'glance', page: 'page-glance', anchor: 'widgets'},
        {id: 'tray', title: 'System Tray', icon: 'settings', page: 'page-glance', anchor: 'tray'},
    ]},
    tasks: {title: 'Tasks', pages: [
        {id: 'tasks', title: 'All Tasks', icon: 'tasks', page: 'page-tasks', count: 'tasks'},
        {id: 'issues', title: 'Issues', icon: 'issues', page: 'page-tasks', count: 'issues'},
        {id: 'prs', title: 'Pull requests', icon: 'pr', page: 'page-tasks', count: 'prs'},
        {id: 'boards', title: 'Project Boards', icon: 'boards', page: 'page-tasks', count: 'boards'},
    ]},
    settings: {title: 'Settings', pages: [
        {id: 'accounts', title: 'Accounts', icon: 'assignees', page: 'accounts'},
        {id: 'settings-preferences', title: 'Preferences', icon: 'settings', page: 'page-preferences'},
        {id: 'settings-startup', title: 'Startup', icon: 'startup', page: 'page-startup'},
        {id: 'settings-about', title: 'About', icon: 'about', page: 'page-about'},
    ]},
};

// Other names pages are asked for by: the popover's menu and the older ids.
const ALIASES = {glance: 'widgets', settings: 'accounts', about: 'settings-about', preferences: 'settings-preferences',
    startup: 'settings-startup', projects: 'boards'};

function pageInfo(id) {
    const wanted = ALIASES[id] ?? id;
    for (const [section, {pages}] of Object.entries(SECTIONS)) {
        const page = pages.find(entry => entry.id === wanted);
        if (page)
            return {section, ...page};
    }
    return null;
}

class App {
    constructor(settings) {
        this.settings = settings;
        this.store = new Store(settings, {follow: true});
        // Organization names: the platform's, and the ones you set (Settings → Organizations).
        this.names = new DisplayNames(this.store.clients, settings);
        // Projects and the repositories to watch, as in Ubuntu's Preferences and Limit repositories.
        this.projects = new ProjectStore(settings, this.store.clients);
        this._organizations = 0;
        this.page = 'issues';
        // Which section shows; the page last open in each section is kept.
        this._lastPage = {glance: 'widgets', tasks: 'issues', settings: 'accounts'};
    }

    get accounts() {
        return this.store.accounts;
    }

    get state() {
        return this.store.state;
    }

    async start() {
        this._wire();
        this.store.connect(() => this.render());
        this.names.connectChanged(() => this._renderOrganizations());
        this.projectsEditor = new ProjectsEditor({
            store: this.projects,
            list: $('project-list'),
            note: $('projects-note'),
            more: $('projects-more'),
            resetBox: $('projects-reset'),
            resetYes: $('projects-reset-yes'),
            resetCancel: $('projects-reset-cancel'),
            notify: text => {
                $('settings-message').textContent = text;
            },
        });
        // Limit repositories & boards, per GitHub account, in a panel at the window's right.
        this.access = new AccessPanel({
            panel: $('access-panel'),
            title: $('access-title'),
            subtitle: $('access-subtitle'),
            body: $('access-body'),
            close: $('access-close'),
            watchList: new WatchList({
                settings: this.settings,
                clients: this.store.clients,
                names: this.names,
                // Only github.com's items: the watch list is github.com's.
                seenRepos: () => this.state.sources
                    .filter(src => src.platform === 'github' && src.account.base === 'https://github.com')
                    .flatMap(src => (src.groups ?? []).concat(src.prGroups ?? []).map(group => group.repo)),
            }),
            boardsList: new BoardsList({settings: this.settings, names: this.names}),
            sourceOf: account => this.state.sources.find(src => src.account.id === account.id),
        });
        // Item actions as the item's account; their messages show at the bottom of the window.
        // Their dialogs (close, labels, assignees, board status) show over the window.
        const dialog = $('action-dialog');
        this.actions = new Actions({store: this.store, notify: text => this.notify(text), showPanel: node => {
            if (!node) {
                dialog.close();
                return;
            }
            dialog.replaceChildren(node);
            if (!dialog.open)
                dialog.showModal();
        }});
        dialog.addEventListener('click', event => {
            // A click on the backdrop closes it.
            if (event.target === dialog)
                dialog.close();
        });
        // A row's ⋮ menu closes on a click elsewhere.
        document.addEventListener('mousedown', event => {
            for (const menu of document.querySelectorAll('.row-menu:not([hidden])')) {
                if (!menu.parentElement.contains(event.target))
                    menu.hidden = true;
            }
        });
        // Tasks → an item's preview, in a panel at the window's right.
        this.preview = new Preview({
            panel: $('preview-panel'),
            icon: $('preview-icon'),
            title: $('preview-title'),
            subtitle: $('preview-subtitle'),
            body: $('preview-body'),
            close: $('preview-close'),
            actions: this.actions,
            accounts: () => this.accounts,
        });
        // A filter bar per Tasks page, as on Ubuntu: each keeps its filters while you switch.
        const redraw = () => this._renderList();
        this.filterBars = {
            tasks: new FilterBar({types: TASK_FILTER_TYPES, onChange: redraw}),
            issues: new FilterBar({types: ['label', 'assignee'], onChange: redraw}),
            prs: new FilterBar({types: ['label', 'assignee'], onChange: redraw}),
            boards: new FilterBar({types: ['assignee'], onChange: redraw}),
        };
        // Items with their comment box open, and what's typed in each, by itemKey().
        this._commenting = new Set();
        this._commentDrafts = new Map();
        // Glance → Widgets: the cards, as on the desktop.
        this.widgets = new WidgetsPage({
            root: $('widgets-page'),
            settings: this.settings,
            notify: text => {
                $('widgets-message').textContent = text;
                clearTimeout(this._widgetsMessage);
                this._widgetsMessage = setTimeout(() => {
                    $('widgets-message').textContent = '';
                }, 4000);
            },
        });
        await listen('open-page', ({payload}) => this.openPage(payload));
        this.openPage('issues');
        await this.store.start();
        // First run: the window opens before it can hear the popover ask for Accounts.
        if (this.accounts.length === 0)
            this.openPage('accounts');
    }

    /** Shows a page by id (see SECTIONS), selecting its section and entry in the sidebars. */
    openPage(id) {
        const info = pageInfo(id) ?? pageInfo('issues');
        if (info.id !== this.page)
            this.preview?.hide();
        this.page = info.id;
        this._lastPage[info.section] = info.id;
        for (const button of document.querySelectorAll('[data-section]'))
            button.setAttribute('aria-current', String(button.dataset.section === info.section));
        $('section-title').textContent = SECTIONS[info.section].title;
        this._renderSectionPages(info.section);
        for (const page of document.querySelectorAll('.page'))
            page.hidden = page.id !== info.page;
        $('page-title').textContent = info.section === 'glance' ? 'Glance' : info.title;
        // Search is for the lists.
        $('search').hidden = info.section !== 'tasks';
        if (info.anchor)
            $(info.anchor).scrollIntoView({block: 'start'});
        else
            document.querySelector('.pages').scrollTop = 0;
        this._hideCard();
        if (info.section === 'tasks')
            this._renderList();
        else
            this._renderSettings();
    }

    /** The section's pages in the second sidebar, with counts for the lists. */
    _renderSectionPages(section) {
        $('section-pages').replaceChildren(...SECTIONS[section].pages.map(page => {
            const count = page.count ? listBadge(page.count, this.state) || '' : '';
            const button = element('button', {attrs: {'type': 'button', 'aria-current': String(page.id === this.page)}}, [
                iconNode(ICONS[page.icon]),
                element('span', {className: 'label', text: page.title}),
                ...count ? [element('span', {className: 'badge', text: count})] : [],
            ]);
            button.addEventListener('click', () => this.openPage(page.id));
            return element('li', {}, [button]);
        }));
    }

    _wire() {
        // Icons named in the page (data-icon) and the app icon.
        for (const node of document.querySelectorAll('[data-icon]')) {
            const url = ICONS[node.dataset.icon];
            node.style.maskImage = `url("${url}")`;
            node.style.webkitMaskImage = `url("${url}")`;
        }
        for (const image of document.querySelectorAll('.app-icon, .about-icon'))
            image.src = appIcon;
        $('about-version').textContent = `Version ${__APP_VERSION__}`;
        $('about-author').textContent = AUTHOR_NAME;
        $('about-author-login').textContent = `@${AUTHOR_GITHUB}`;
        const links = {
            author: `https://github.com/${AUTHOR_GITHUB}`,
            issues: `${REPO_URL}/issues`,
            fork: `${REPO_URL}/fork`,
            contributing: `${REPO_URL}/blob/main/CONTRIBUTING.md`,
        };
        for (const button of document.querySelectorAll('[data-link]'))
            button.addEventListener('click', () => openLink(links[button.dataset.link]).catch(e => console.warn('sourceglance: link refused', e)));

        for (const button of document.querySelectorAll('[data-section]'))
            button.addEventListener('click', () => this.openPage(this._lastPage[button.dataset.section]));
        $('exit').addEventListener('click', () => quitApp());
        $('refresh').addEventListener('click', () => {
            this.store.refresh();
            this.updates.check();
        });
        // Update available, next to Refresh, and Check for updates in About.
        this.updates = new UpdateButton({button: $('update-available'), settings: this.settings});
        $('check-updates').checked = this.settings.get('check-updates', true);
        $('check-updates').addEventListener('change', () => this.settings.set('check-updates', $('check-updates').checked));
        this.settings.connect(key => {
            if (key !== 'check-updates')
                return;
            $('check-updates').checked = this.settings.get('check-updates', true);
            this.updates.check({force: true});
        });
        this.updates.check({force: true});
        $('search').addEventListener('input', () => this._renderList());
        $('accounts-button').addEventListener('click', () => ($('accounts-card').hidden ? this._showCard() : this._hideCard()));
        document.addEventListener('mousedown', event => {
            if (!$('accounts-card').hidden && !$('accounts-card').contains(event.target) && !$('accounts-button').contains(event.target))
                this._hideCard();
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape')
                this._hideCard();
        });
        for (const tab of document.querySelectorAll('.big-tabs [role=tab]')) {
            tab.addEventListener('click', () => {
                for (const other of document.querySelectorAll('.big-tabs [role=tab]'))
                    other.setAttribute('aria-selected', String(other === tab));
                $('tab-organizations').hidden = tab.dataset.tab !== 'organizations';
                $('tab-projects').hidden = tab.dataset.tab !== 'projects';
            });
        }
        // Settings → Accounts: GitHub, GitLab, or a self-hosted instance, in the sign-in dialog.
        this.signInWizard = new SignInWizard({
            dialog: $('sign-in-dialog'),
            save: (record, reference) => saveAccount(this.store.list, secrets, record, reference),
            notify: text => this.notify(text),
        });
        $('add-github').addEventListener('click', () => this.signInWizard.open({platform: 'github', base: GITHUB_COM}));
        $('add-gitlab').addEventListener('click', () => this.signInWizard.open({platform: 'gitlab', base: GITLAB_COM}));
        $('add-self-hosted').addEventListener('click', () => this.signInWizard.open());

        // Settings: the menu bar, the Dock icon and starting at login.
        $('bar-enabled').addEventListener('change', () => this.settings.set('bar-enabled', $('bar-enabled').checked));
        for (const radio of document.querySelectorAll('input[name=layout]'))
            radio.addEventListener('change', () => this.settings.set('layout', radio.value));
        $('refresh-interval').addEventListener('change', () => {
            const minutes = Math.min(120, Math.max(1, Math.round(Number($('refresh-interval').value) || 10)));
            $('refresh-interval').value = String(minutes);
            this.settings.set('refresh-interval', minutes);
        });
        $('group-by').addEventListener('change', () => this.settings.set('group-by', $('group-by').value));
        for (const box of document.querySelectorAll('input[name=button]')) {
            box.addEventListener('change', () => this.settings.set('toolbar-buttons',
                [...document.querySelectorAll('input[name=button]:checked')].map(b => b.value)));
        }
        $('dock-icon').addEventListener('change', async () => {
            await this.settings.set('show-dock-icon', $('dock-icon').checked);
            await setDockIcon($('dock-icon').checked);
        });
        $('start-at-login').addEventListener('change', async () => {
            const wanted = $('start-at-login').checked;
            try {
                await setStartAtLogin(wanted);
                await this.settings.set('start-automatically', wanted);
            } catch (e) {
                $('startup-message').textContent = `Couldn’t change the login item: ${e}`;
            }
            $('start-at-login').checked = await startAtLogin();
        });

        // Uninstall: asks first, in the page, then Rust removes the app and quits.
        $('uninstall').addEventListener('click', () => {
            $('uninstall-question').textContent = $('remove-data').checked
                ? 'Move Source Glance to the Trash and remove your sign-ins and settings? You’ll have to sign in again if you reinstall it.'
                : 'Move Source Glance to the Trash? Your sign-ins and settings are kept for when you reinstall it.';
            $('uninstall-confirm').hidden = false;
            $('uninstall').disabled = true;
        });
        $('uninstall-cancel').addEventListener('click', () => {
            $('uninstall-confirm').hidden = true;
            $('uninstall').disabled = false;
        });
        $('uninstall-yes').addEventListener('click', async () => {
            $('uninstall-yes').disabled = true;
            $('uninstall-message').textContent = 'Uninstalling…';
            try {
                await uninstall($('remove-data').checked);
                $('uninstall-message').textContent = 'Source Glance is in the Trash. Goodbye!';
            } catch (e) {
                $('uninstall-message').textContent = `Couldn’t uninstall: ${e}`;
                $('uninstall-confirm').hidden = true;
                $('uninstall').disabled = false;
                $('uninstall-yes').disabled = false;
            }
        });
    }

    async _renderSettings() {
        $('bar-enabled').checked = this.settings.get('bar-enabled', true) !== false;
        const layout = this.settings.get('layout', 'separate');
        for (const radio of document.querySelectorAll('input[name=layout]'))
            radio.checked = radio.value === layout;
        $('refresh-interval').value = String(this.settings.get('refresh-interval', 10));
        $('group-by').value = normalizeGroupBy(this.settings.get('group-by', 'project'));
        this._renderOrganizations();
        this.projectsEditor.render();
        const buttons = toolbarButtons(this.settings);
        for (const box of document.querySelectorAll('input[name=button]'))
            box.checked = buttons.includes(box.value);
        $('dock-icon').checked = this.settings.get('show-dock-icon', false);
        $('start-at-login').checked = await startAtLogin();
    }

    /**
     * Settings → Organizations, as on Ubuntu (src/window/pages/organizations.js): one row per
     * organization login across accounts, the platforms that have it, and an editable name that
     * offers every organization's name. Typing waits for Enter or leaving the field.
     */
    async _renderOrganizations() {
        if ($('page-preferences').hidden)
            return;
        const list = $('organization-list');
        // Don't redraw under someone typing a name.
        if (list.contains(document.activeElement))
            return;
        const generation = ++this._organizations;
        const found = await Promise.all(this.accounts.map(async account => ({account, orgs: await this.names.discover(account)})));
        if (generation !== this._organizations || list.contains(document.activeElement))
            return;
        const unique = new Map();
        for (const {account, orgs} of found) {
            for (const org of orgs) {
                const key = org.login.toLowerCase();
                if (!unique.has(key))
                    unique.set(key, {account, org, platforms: []});
                const where = accountTitle({...account, login: ''});
                if (!unique.get(key).platforms.includes(where))
                    unique.get(key).platforms.push(where);
            }
        }
        // What the field offers: every organization of every account, by its name (or login).
        const choices = [];
        for (const {account, org} of unique.values()) {
            const choice = this.names.nameOf(account, org.login) || org.login;
            if (!choices.some(known => known.toLowerCase() === choice.toLowerCase()))
                choices.push(choice);
        }
        $('organization-choices').replaceChildren(...choices.map(choice => element('option', {attrs: {value: choice}})));
        const entries = [...unique.values()].sort((a, b) => a.org.login.localeCompare(b.org.login));
        list.replaceChildren(...entries.map(({account, org, platforms}) => this._organizationRow(account, org.login, platforms)));
        list.hidden = entries.length === 0;
        $('no-organizations').hidden = entries.length > 0;
        this.names.load(found.flatMap(({account, orgs}) => orgs.map(({login}) => ({account, login}))));
    }

    _organizationRow(account, login, platforms) {
        const input = element('input', {attrs: {'type': 'text', 'list': 'organization-choices', 'maxlength': '60',
            'aria-label': `Name for ${login}`, 'spellcheck': 'false'}});
        input.value = this.names.nameOf(account, login) || login;
        let saved = input.value.trim();
        const save = () => {
            const name = input.value.trim();
            if (name === saved)
                return;
            saved = name;
            // The login alone is no name: it goes back to what the platform says.
            this.names.setOverride(account, login, name.toLowerCase() === login.toLowerCase() ? '' : name)
                .catch(e => console.error('sourceglance: saving the name failed', e));
        };
        input.addEventListener('change', save);
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                save();
            }
        });
        return element('li', {}, [
            element('span', {className: 'who'}, [element('span', {text: `@${login}`}), element('small', {text: platforms.join(' · ')})]),
            input,
        ]);
    }

    /**
     * What the loaded items tell Settings, as on Ubuntu: their organizations and repositories,
     * the submodules of those repositories, and the project boards (platform projects).
     */
    _noteOrganizations() {
        for (const src of this.state.sources) {
            const groups = (src.groups ?? []).concat(src.prGroups ?? []);
            this.names.noteSeen(src.account, [...new Set(groups.map(group => organizationOf(group.repo)))]);
            const repos = [...new Set(groups.map(group => group.repo))];
            this.projects.noteRepos(repos);
            this.projects.discoverSubmodules(src.account, repos);
        }
        this.projects.noteBoards(this.state.sources.flatMap(src => (src.boards ?? []).map(board => board.title)));
    }

    _accountsMessage(text) {
        $('accounts-message').textContent = text;
    }

    render() {
        this._noteOrganizations();
        this._renderStatus();
        this._renderSectionPages(pageInfo(this.page).section);
        this._renderAccounts();
        this.widgets?.update(this.state);
        if (!$('accounts-card').hidden)
            this._showCard();
        if (pageInfo(this.page).section === 'tasks')
            this._renderList();
    }

    _renderStatus() {
        const {status, problem, updatedAt: updated, refreshing} = this.state;
        let text = status === 'signed-out' ? 'Not signed in' : updated ? `Updated ${timeAgo(updated)}` : '';
        if (refreshing)
            text = 'Refreshing…';
        if (problem)
            text = `${problem.title}: ${problem.kind === 'signed-out' ? 'signed out' : problem.kind}`;
        $('status').textContent = text;
        $('status').classList.toggle('problem', Boolean(problem));
    }

    _renderAccounts() {
        const list = $('account-list');
        list.replaceChildren(...this.accounts.map(account => {
            const remove = element('button', {text: 'Sign out', attrs: {type: 'button'}});
            remove.addEventListener('click', async () => {
                remove.disabled = true;
                try {
                    // Taking the account off the list makes the popover reload.
                    await removeAccount(this.store.list, secrets, account);
                } catch (e) {
                    remove.disabled = false;
                    this._accountsMessage(`Couldn’t sign out of ${accountTitle(account)}: ${e?.message ?? e}`);
                }
            });
            const actions = [remove];
            if (account.platform === 'github') {
                const limit = element('button', {text: 'Limit repositories & boards', attrs: {type: 'button'}});
                limit.addEventListener('click', () => this.access.toggle(account));
                actions.unshift(limit);
            }
            return element('li', {}, [element('span', {text: accountTitle(account)}),
                element('span', {className: 'account-actions'}, actions)]);
        }));
        $('no-accounts').hidden = this.accounts.length > 0;
        // An account signed out: its panel goes too.
        if (this.access.owner && !this.accounts.some(account => account.id === this.access.owner))
            this.access.hide();
    }

    /**
     * The Tasks pages: All Tasks (one list, newest first), Issues and Pull requests (grouped by
     * Group by, like the popovers), and Project Boards. The header's search filters them.
     */
    _renderList() {
        // A redraw (a refresh, say) keeps the comment box you're typing in focused.
        const active = document.activeElement;
        const typing = active?.matches?.('.comment-box textarea')
            ? {key: active.dataset.key, start: active.selectionStart, end: active.selectionEnd} : null;
        this._drawList();
        if (typing) {
            const box = [...$('list-body').querySelectorAll('.comment-box textarea')].find(node => node.dataset.key === typing.key);
            box?.focus();
            box?.setSelectionRange(typing.start, typing.end);
        }
    }

    _drawList() {
        const body = $('list-body');
        const terms = searchTerms($('search').value);
        const loaded = this.state.sources.filter(src => src.status !== 'signed-out' && src.updatedAt);
        const notes = this.state.sources.flatMap(src => {
            if (src.status === 'signed-out')
                return [element('p', {className: 'hint', text: `${src.title}: not signed in. Sign in again under Settings → Accounts.`})];
            if (src.status === 'error')
                return [element('p', {className: 'hint', text: `${src.title}: ${errorText(src.error, this.state.intervalMinutes)}`})];
            return [];
        });
        if (this.accounts.length === 0) {
            $('filter-bar').replaceChildren();
            body.replaceChildren(element('p', {className: 'empty-state', text: 'Sign in to see what’s assigned to you.'}));
            return;
        }
        const bar = this.filterBars[this.page];
        if (bar)
            $('filter-bar').replaceChildren(bar.widget);
        const nothing = (isDefault, fallback) => element('p', {className: 'empty-state',
            text: terms.length ? 'Nothing matches your search.' : isDefault ? fallback : 'Nothing matches these filters.'});
        if (this.page === 'tasks') {
            const all = allTasks(loaded);
            bar.update(all, loaded);
            const tasks = filterTasks(all, bar.filters, terms);
            body.replaceChildren(...notes, tasks.length
                ? element('ul', {className: 'tasks'}, tasks.map(task => (task.item ? this._item(task.item, true) : this._draft(task.board, task.draft))))
                : nothing(bar.isDefault, 'Nothing assigned to you.'));
            return;
        }
        if (this.page === 'boards') {
            const boards = loaded.filter(src => src.platform === 'github').flatMap(src => src.boards ?? []);
            bar.update(boards.flatMap(board => board.drafts).map(asTask), loaded);
            const groups = boards.map(board => ({board, drafts: filterDraftsBy(board, bar.filters).drafts.filter(draft =>
                filterTasks([{title: draft.title, status: draft.status, repo: board.title}], [], terms).length > 0)}))
                .filter(({drafts}) => drafts.length > 0);
            body.replaceChildren(...notes, ...groups.length ? groups.map(({board, drafts}) => element('section', {className: 'task-group'}, [
                element('h3', {}, [element('span', {text: board.title}), element('span', {className: 'count', text: String(drafts.length)})]),
                element('ul', {className: 'tasks'}, drafts.map(draft => this._draft(board, draft))),
            ])) : [nothing(bar.isDefault, 'No board items assigned to you.')]);
            return;
        }
        const groupsOf = src => (this.page === 'issues' ? src.groups : src.prGroups) ?? [];
        const ui = {settings: this.settings};
        const byProject = normalizeGroupBy(this.settings.get('group-by', 'project')) === 'project';
        bar.update(loaded.flatMap(src => groupsOf(src).flatMap(group => group.issues)).map(asTask), loaded);
        const groups = groupsFor(ui, loaded, groupsOf)
            .map(group => ({...group, issues: (filterGroupsBy([group], bar.filters)[0]?.issues ?? [])
                .filter(item => itemMatches(item, terms))}))
            .filter(group => group.issues.length > 0);
        body.replaceChildren(...notes, ...groups.length ? groups.map(group => element('section', {className: 'task-group'}, [
            element('h3', {}, [element('span', {text: group.title}), element('span', {className: 'count', text: String(group.issues.length)})]),
            element('ul', {className: 'tasks'}, group.issues.map(item => this._item(item, !(byProject && group.title === item.repo)))),
        ])) : [nothing(bar.isDefault, this.page === 'issues' ? 'No open issues assigned to you.' : 'No open pull requests for you.')]);
    }

    /** Copies `text` and says so. */
    async _copy(text, done) {
        try {
            await navigator.clipboard.writeText(text);
            this.notify(done);
        } catch {
            this.notify('Couldn’t copy to the clipboard.');
        }
    }

    /** A row's ⋮ menu: `entries` are [label, icon, onClick]. */
    _rowMenu(entries) {
        const menu = element('div', {className: 'row-menu', attrs: {role: 'menu', hidden: ''}}, entries.map(([label, icon, onClick]) => {
            const entry = element('button', {className: 'flat', attrs: {type: 'button', role: 'menuitem'}}, [iconNode(icon), element('span', {text: label})]);
            entry.addEventListener('click', () => {
                menu.hidden = true;
                onClick();
            });
            return entry;
        }));
        const toggle = element('button', {className: 'flat', attrs: {'type': 'button', 'title': 'More', 'aria-label': 'More', 'aria-haspopup': 'menu'}},
            [iconNode(ICONS.more)]);
        toggle.addEventListener('click', () => {
            for (const other of document.querySelectorAll('.row-menu:not([hidden])'))
                other.hidden = other !== menu || !menu.hidden;
            menu.hidden = !menu.hidden;
        });
        return element('span', {className: 'menu-anchor'}, [toggle, menu]);
    }

    /** A short message at the bottom of the window, like Ubuntu's toasts. */
    notify(text) {
        const toast = $('toast');
        toast.textContent = text;
        toast.hidden = false;
        clearTimeout(this._toastTimer);
        this._toastTimer = setTimeout(() => {
            toast.hidden = true;
        }, 4000);
    }

    /**
     * An issue or pull request: its state, number and title, its repository and labels, then
     * Preview, Comment (with its count), Close, a button per board it's on, Open and a ⋮ menu
     * (Labels, Assignees, Copy reference, Copy link). Clicking the title opens the preview too;
     * Comment shows a comment box under the item, which stays open while the list redraws.
     */
    _item(item, showRepo) {
        const pr = item.kind === 'pr';
        const key = itemKey(item);
        const button = (icon, title, onClick) => {
            const node = element('button', {className: 'flat', attrs: {'type': 'button', title, 'aria-label': title}}, [iconNode(icon)]);
            node.addEventListener('click', onClick);
            return node;
        };
        const preview = button(ICONS.preview, 'Preview', () => this.preview.show(item));
        const comment = button(ICONS.comment, 'Comment', () => {
            if (this._commenting.has(key)) {
                this._commenting.delete(key);
                this._commentDrafts.delete(key);
            } else {
                this._commenting.add(key);
            }
            this._focusComment = this._commenting.has(key) ? key : null;
            this._renderList();
        });
        comment.setAttribute('aria-pressed', String(this._commenting.has(key)));
        if (item.comments)
            comment.append(element('span', {className: 'badge', text: String(item.comments)}));
        const close = button(pr ? ICONS.prClosed : ICONS.issueClosed, 'Close', () => this.actions.run(item, 'close'));
        const boards = (item.boards ?? []).map(board => button(ICONS.boards,
            `Move on ${board.title} (now ${board.status ?? 'No status'})`, () => this.actions.run(item, 'status', board)));
        const open = button(ICONS.open, 'Open in the browser', () => openLink(item.url).catch(e => console.warn('sourceglance: link refused', e)));
        open.disabled = !item.url;
        const menu = this._rowMenu([
            ['Labels…', ICONS.label, () => this.actions.run(item, 'labels')],
            ['Assignees…', ICONS.assignees, () => this.actions.run(item, 'assignees')],
            ['Copy reference', ICONS.copy, () => this._copy(`${item.repo}${itemRef(item)}`, 'Reference copied')],
            ...item.url ? [['Copy link', ICONS.copy, () => this._copy(item.url, 'Link copied')]] : [],
        ]);
        const labels = (item.labels ?? []).map(label => element('span', {className: 'label', text: label.name}));
        const state = iconNode(pr ? ICONS.pr : ICONS.issue);
        state.classList.add(pr ? 'state-pr' : 'state-open');
        const title = element('button', {className: 'title-link', attrs: {type: 'button', title: 'Preview'}},
            [`${itemRef(item)}  ${item.title}${pr && item.reason === 'review' ? ' · review requested' : ''}`]);
        title.addEventListener('click', () => this.preview.show(item));
        const row = element('li', {}, [
            state,
            iconNode(item.platform === 'gitlab' ? ICONS.gitlab : ICONS.github),
            element('span', {className: 'who'}, [title, element('small', {text: showRepo ? item.repo : ''})]),
            labels.length ? element('span', {className: 'labels'}, labels) : element('span'),
            element('span', {className: 'row-actions'}, [preview, comment, close, ...boards, open, menu]),
        ]);
        // Working with another item closes the preview of this one.
        row.addEventListener('mousedown', () => this.preview.leave(item), true);
        if (this.state.busy?.includes(key))
            row.classList.add('busy');
        if (this._commenting.has(key))
            row.append(this._commentBox(item));
        return row;
    }

    /** The comment box under an item: the editor, Cancel and Comment. Both close it. */
    _commentBox(item) {
        const key = itemKey(item);
        const close = () => {
            this._commenting.delete(key);
            this._commentDrafts.delete(key);
            this._renderList();
        };
        let send = null;
        const post = element('button', {className: 'primary', text: 'Comment', attrs: {type: 'button', title: '⌘Return'}});
        const editor = markdownEditor({text: this._commentDrafts.get(key) ?? '', rows: 3, label: 'Comment',
            placeholder: 'Write a comment (Markdown)', onSubmit: () => send(), onInput: text => {
                this._commentDrafts.set(key, text);
                post.disabled = commentRequests(item, text).length === 0;
            }});
        post.disabled = commentRequests(item, editor.textarea.value).length === 0;
        send = () => {
            const text = editor.textarea.value;
            if (commentRequests(item, text).length === 0)
                return;
            close();
            this.actions.send(item, commentRequests(item, text), 'Comment posted');
        };
        post.addEventListener('click', () => send());
        const cancel = element('button', {text: 'Cancel', attrs: {type: 'button'}});
        cancel.addEventListener('click', close);
        editor.textarea.dataset.key = key;
        const box = element('div', {className: 'comment-box'}, [editor.widget, element('div', {className: 'row-buttons'}, [
            element('small', {className: 'hint', text: 'Markdown · ⌘Return posts'}), cancel, post])]);
        if (this._focusComment === key) {
            this._focusComment = null;
            requestAnimationFrame(() => editor.focus());
        }
        return box;
    }

    /** A draft on a project board: its title, status and the board. */
    _draft(board, draft) {
        const {item, board: target} = draftTarget(board, draft);
        const open = element('button', {className: 'flat', attrs: {type: 'button', title: 'Open the board'}}, [iconNode(ICONS.open)]);
        open.disabled = !board.url;
        open.addEventListener('click', () => openLink(board.url).catch(e => console.warn('sourceglance: link refused', e)));
        // Drafts on the board itself can be previewed; items that are issues or PRs elsewhere can't.
        const canPreview = Boolean(item.draftId);
        const title = canPreview
            ? element('button', {className: 'title-link', attrs: {type: 'button', title: 'Preview'}}, [draft.title || 'Untitled draft'])
            : element('span', {text: draft.title || 'Untitled draft'});
        title.addEventListener('click', () => canPreview && this.preview.show(item));
        const preview = element('button', {className: 'flat', attrs: {'type': 'button', 'title': 'Preview', 'aria-label': 'Preview'}},
            [iconNode(ICONS.preview)]);
        preview.disabled = !canPreview;
        preview.addEventListener('click', () => this.preview.show(item));
        const move = element('button', {className: 'flat', attrs: {'type': 'button', 'title': 'Move to status', 'aria-label': 'Move to status'}},
            [iconNode(ICONS.boards)]);
        move.disabled = !board.fieldId || !(board.options?.length > 0);
        move.addEventListener('click', () => this.actions.run(item, 'status', target));
        const row = element('li', {className: 'draft', attrs: {'data-key': item.number ?? ''}}, [
            iconNode(ICONS.draft),
            element('span', {className: 'who'}, [title,
                element('small', {text: [draft.status ?? 'No status', board.title].join(' · ')})]),
            element('span', {className: 'row-actions'}, [preview, move, open, this._rowMenu([
                ['Copy title', ICONS.copy, () => this._copy(draft.title ?? '', 'Title copied')],
                ...board.url ? [['Copy board link', ICONS.copy, () => this._copy(board.url, 'Link copied')]] : [],
            ])]),
        ]);
        row.addEventListener('mousedown', () => this.preview.leave(item), true);
        return row;
    }

    /** The Accounts card under the header's button, as on Ubuntu. */
    _showCard() {
        const card = $('accounts-card');
        const people = this.state.sources.map(src => {
            const initials = (src.login ?? src.title).replace(/^@/, '').slice(0, 2).toUpperCase();
            const status = src.status === 'signed-out' || src.error?.kind === 'auth' ? 'bad'
                : src.status === 'error' || !src.updatedAt ? 'wait' : 'ok';
            const label = {ok: 'Signed in', wait: src.status === 'error' ? 'Couldn’t load' : 'Loading', bad: 'Signed out'}[status];
            return element('div', {className: 'person'}, [
                element('span', {className: 'avatar', attrs: {'aria-hidden': 'true'}}, [initials,
                    element('span', {className: 'platform'}, [iconNode(src.platform === 'gitlab' ? ICONS.gitlab : ICONS.github)])]),
                element('span', {className: 'who'}, [element('span', {text: accountTitle({...src.account, login: ''})}),
                    element('small', {text: src.login ? `@${src.login}` : ''})]),
                element('span', {className: `dot ${status}`, attrs: {title: label, 'aria-label': label}}),
            ]);
        });
        const action = (text, icon, onClick) => {
            const button = element('button', {className: 'action', attrs: {type: 'button'}}, [iconNode(icon), element('span', {text})]);
            button.addEventListener('click', onClick);
            return button;
        };
        const signOutAll = action('Sign out of all', ICONS.quit, () => {
            confirm.hidden = false;
        });
        const confirm = element('div', {className: 'confirm', attrs: {hidden: ''}}, [
            element('p', {text: 'Sign out of every account? You’ll need to sign in again to see your lists.'}),
        ]);
        const cancel = element('button', {text: 'Cancel', attrs: {type: 'button'}});
        const yes = element('button', {className: 'danger', text: 'Sign out of all', attrs: {type: 'button'}});
        cancel.addEventListener('click', () => {
            confirm.hidden = true;
        });
        yes.addEventListener('click', async () => {
            for (const account of [...this.accounts]) {
                try {
                    await removeAccount(this.store.list, secrets, account);
                } catch (e) {
                    this._accountsMessage(`Couldn’t sign out of ${accountTitle(account)}: ${e?.message ?? e}`);
                }
            }
            this._hideCard();
        });
        confirm.append(element('div', {className: 'row-buttons'}, [cancel, yes]));
        card.replaceChildren(...people, ...people.length ? [element('hr')] : [],
            action(people.length ? 'Add another account' : 'Add an account', ICONS.signIn, () => {
                this.openPage('accounts');
                $('add-github').focus();
            }),
            action('Manage accounts', ICONS.settings, () => this.openPage('accounts')),
            ...people.length ? [signOutAll, confirm] : []);
        card.hidden = false;
        $('accounts-button').setAttribute('aria-expanded', 'true');
    }

    _hideCard() {
        $('accounts-card').hidden = true;
        $('accounts-button').setAttribute('aria-expanded', 'false');
    }
}

const settings = await new Settings().load();
new App(settings).start();
