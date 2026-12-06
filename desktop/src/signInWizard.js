// The add-account dialog, as on Ubuntu (src/window/pages/addAccount.js, ADR 0007). For
// github.com and gitlab.com it starts at the ways to sign in. "Connect a self-hosted instance"
// first asks for the platform and the instance's address, checks that it answers and really is
// that platform, then signs in. Each way to sign in says which repositories it reaches. A
// self-hosted browser sign-in uses an application you register on the instance.
import {
    GITHUB_COM,
    GITLAB_COM,
    accountId,
    accountTitle,
    githubUrls,
    gitlabUrls,
    hostLabel,
    httpAllowed,
    isValidClientId,
    parseInstanceUrl,
} from '@shared/accounts.js';
import {FULL_ACCESS_SCOPE} from '@shared/model.js';
import {GITHUB_APP_CLIENT_ID, GITLAB_CLIENT_ID, OAUTH_CLIENT_ID, SHOW_OTHER_SIGN_IN_OPTIONS} from '@lib/config.js';

import {ApiError, DeviceFlowError} from './platform/http.js';
import {GitHubClient} from './platform/github.js';
import {GitLabClient} from './platform/gitlab.js';
import {allowInstance, copyDeviceCode, holdToken, openLink} from './platform/tauri.js';
import {ICONS, LOCAL_NETWORK_TEXT, element, iconNode} from './views.js';

const NAMES = {github: 'GitHub', gitlab: 'GitLab'};

function urlErrorText(error) {
    switch (error) {
    case 'empty':
        return 'Enter the address of your instance.';
    case 'scheme':
        return 'Use an https:// address.';
    case 'credentials':
        return 'Leave out the user name and password: you sign in in the next step.';
    case 'query':
        return 'Enter just the address, without ? or #.';
    default:
        return 'That isn’t a valid address.';
    }
}

/** What went wrong, in words; null when the sign-in was cancelled. */
function describeError(platform, error) {
    const name = NAMES[platform];
    if (error?.name === 'AbortError')
        return null;
    if (error instanceof DeviceFlowError) {
        switch (error.kind) {
        case 'expired':
            return 'The sign-in code expired. Try again.';
        case 'denied':
            return `Sign-in was cancelled on ${name}.`;
        default:
            return `${name} sign-in failed (${error.detail}).`;
        }
    }
    if (!(error instanceof ApiError))
        return `Something went wrong: ${error?.message ?? error}`;
    switch (error.kind) {
    case 'auth':
        return `${name} rejected this sign-in.`;
    case 'forbidden':
        return platform === 'gitlab' ? 'This token doesn’t have the required scope (api, or read_api to only read).'
            : 'This token doesn’t have the required permissions.';
    case 'rate-limit':
        return `${name} rate limit reached. Try again later.`;
    case 'local-network':
        return LOCAL_NETWORK_TEXT;
    case 'network':
        return 'Couldn’t connect. Check the address and your connection, and that this Mac trusts the instance’s certificate.';
    case 'insecure':
        return 'This address uses plain http:// but isn’t on your local network. Use https://.';
    default:
        return `${name} returned an error (HTTP ${error.status}).`;
    }
}

/** The ways to sign in to GitHub; `base` is github.com or a GitHub Enterprise Server. */
function githubMethods(base) {
    const dotCom = base === GITHUB_COM;
    const urls = githubUrls(base);
    const methods = [];
    if (dotCom) {
        methods.push({
            id: 'app', method: 'device', clientId: GITHUB_APP_CLIENT_ID, scope: null,
            title: 'Sign in with GitHub',
            note: 'Only repositories where the Source Glance app is installed: yours and those of organizations that install it. Other public repositories are read-only.',
            unavailable: GITHUB_APP_CLIENT_ID ? null : 'Not available in this build: the GitHub App isn’t configured.',
            works: ['Issues and pull requests assigned to you, where the app is installed',
                'Comment, close, label and assign there',
                'Project boards (an organization’s once the app is installed)'],
            wont: ['Repositories without the app (public ones are read-only)',
                'Grouping git submodules on its own: the app can’t read code'],
        });
        if (SHOW_OTHER_SIGN_IN_OPTIONS && OAUTH_CLIENT_ID) {
            // GitHub Apps ignore scopes; this OAuth App needs `repo` and `project`.
            methods.push({
                id: 'oauth', method: 'device', clientId: OAUTH_CLIENT_ID, scope: FULL_ACCESS_SCOPE,
                title: 'Sign in with full access',
                note: 'Every repository you can view, unless an organization blocks third-party apps. Grants write access to all of them.',
                works: ['Every repository you can view', 'Project boards', 'Grouping git submodules on its own'],
                wont: ['Organizations that block third-party apps', 'Narrow permissions: it can write to every repository'],
            });
        }
    } else {
        methods.push({
            id: 'device', method: 'device', clientId: null, needsClientId: true, scope: FULL_ACCESS_SCOPE,
            title: 'Sign in with the browser',
            note: 'With an OAuth app: every repository you can view, unless an organization restricts OAuth apps. With a GitHub App: only repositories where that app is installed. You register the app on your instance, with Device Flow enabled.',
            registerUrl: urls.newApp,
            works: ['Everything the app you register can reach', 'Comment, close, label and assign'],
            wont: ['Repositories without the app, if it’s a GitHub App',
                'Grouping git submodules on its own, unless it’s an OAuth app'],
        });
    }
    methods.push({
        id: 'pat', method: 'pat',
        title: 'Personal access token',
        note: dotCom
            ? 'Fine-grained token: only the repositories of one owner, you or one organization (which may need to approve it). Classic token with the repo scope: every repository you can view.'
            : 'Classic token with the repo scope: every repository you can view. Fine-grained token (where your instance offers it): only the repositories of one owner, you or one organization.',
        tokenUrl: urls.newToken,
        tokenHint: dotCom
            ? 'Fine-grained: Issues and Pull requests (read and write), Metadata (read); Contents (read) only if you want submodules found. Classic: repo and project.'
            : 'Scopes: repo and project.',
        works: ['Issues, pull requests, comments, labels and assignees, as far as the token allows',
            'Grouping git submodules on its own, with Contents (read) or the repo scope'],
        wont: [dotCom ? 'Repositories of other owners: a fine-grained token covers one owner'
            : 'Repositories the token can’t see',
        'Organizations that haven’t approved the token'],
    });
    return methods;
}

/**
 * The ways to sign in to GitLab; `base` is gitlab.com or a self-managed instance, and `probe`
 * what the instance check found ({device}: whether it offers browser sign-in, 17.1 and later).
 */
function gitlabMethods(base, probe = null) {
    const dotCom = base === GITLAB_COM;
    const urls = gitlabUrls(base);
    const deviceOffered = dotCom || probe?.device;
    return [{
        id: 'device', method: 'device',
        clientId: dotCom ? GITLAB_CLIENT_ID : null,
        needsClientId: !dotCom,
        title: 'Sign in with the browser',
        note: dotCom
            ? 'Every project you can view, with the api scope.'
            : 'Every project you can view, with the api scope. You register an application on your instance: not confidential, scope api.',
        registerUrl: dotCom ? null : urls.newApp,
        unavailable: dotCom && !GITLAB_CLIENT_ID ? 'Not available in this build: the GitLab application isn’t configured.'
            : !deviceOffered ? 'This instance doesn’t offer browser sign-in for apps (GitLab 17.1 or later does).' : null,
        works: ['Every project you can view', 'Comment, close, label and assign', 'Grouping git submodules on its own'],
        wont: dotCom ? [] : ['Instances older than GitLab 17.1'],
    }, {
        id: 'pat', method: 'pat',
        title: 'Personal access token',
        note: 'Every project you can view. Group and project access tokens reach only their own group or project, so they don’t suit Source Glance.',
        tokenUrl: urls.newToken,
        tokenHint: 'Scope: api (or read_api to only read).',
        works: ['Every project you can view', 'Comment, close, label and assign, with the api scope',
            'Grouping git submodules on its own'],
        wont: ['Changing anything with read_api: it only reads',
            'Group and project access tokens: they reach only their own group or project'],
    }];
}

function client(platform, base) {
    return platform === 'gitlab' ? new GitLabClient('dev', {base}) : new GitHubClient('dev', base);
}

function button(text, {primary = false} = {}) {
    return element('button', {className: primary ? 'primary' : '', text, attrs: {type: 'button'}});
}

/** A row that leads to the next step: a title, a line under it, and an arrow. */
function nextRow(title, subtitle, onClick, {disabled = false} = {}) {
    const row = element('button', {className: 'wizard-row', attrs: {type: 'button'}}, [
        element('span', {className: 'wizard-row-text'}, [element('strong', {text: title}),
            ...subtitle ? [element('span', {className: 'hint', text: subtitle})] : []]),
        iconNode(ICONS.chevron),
    ]);
    row.disabled = disabled;
    row.addEventListener('click', onClick);
    return row;
}

/** What works with a way to sign in (✓) and what won't (✗). */
function featureList({works = [], wont = []}) {
    const line = (icon, className, text) => element('li', {className}, [iconNode(icon), element('span', {text})]);
    return element('ul', {className: 'features'}, [...works.map(text => line(ICONS.check, 'works', text)),
        ...wont.map(text => line(ICONS.cross, 'wont', text))]);
}

/** A link to a page on the instance, e.g. to register an app or create a token. */
function linkRow(title, subtitle, url) {
    const row = element('button', {className: 'wizard-row', attrs: {type: 'button', title: url}}, [
        element('span', {className: 'wizard-row-text'}, [element('strong', {text: title}),
            element('span', {className: 'hint', text: subtitle})]),
        iconNode(ICONS.external),
    ]);
    row.addEventListener('click', () => openLink(url).catch(e => console.warn('sourceglance: link refused', e)));
    return row;
}

export class SignInWizard {
    /**
     * `dialog` is an empty <dialog>. `save(record, reference)` adds the account; `notify(text)`
     * shows a message at the bottom of the window.
     */
    constructor({dialog, save, notify}) {
        this._dialog = dialog;
        this._save = save;
        this._notify = notify;
        this._stack = [];
        this._controller = null;
        this._back = element('button', {className: 'flat', attrs: {'type': 'button', 'title': 'Back', 'aria-label': 'Back'}},
            [iconNode(ICONS.back)]);
        this._back.addEventListener('click', () => this._pop());
        const close = element('button', {className: 'flat', attrs: {'type': 'button', 'title': 'Close', 'aria-label': 'Close'}},
            [iconNode(ICONS.close)]);
        close.addEventListener('click', () => dialog.close());
        this._title = element('h3');
        this._body = element('div', {className: 'dialog-body'});
        this._message = element('p', {className: 'wizard-message', attrs: {role: 'status', hidden: ''}});
        dialog.replaceChildren(element('div', {className: 'dialog-header'}, [this._back, this._title, close]),
            this._body, this._message);
        // Closing stops whatever the dialog was waiting for: a check, or a sign-in.
        dialog.addEventListener('close', () => {
            this._controller?.abort();
            this._controller = null;
            this._stack = [];
            this._body.replaceChildren();
        });
    }

    /**
     * Opens the dialog: with `platform` and the github.com or gitlab.com `base`, at the ways
     * to sign in; with a self-hosted `base`, at its address, checked; with neither, at the
     * choice of platform. `startWith: 'pat'` goes straight to pasting a token.
     */
    open({platform = null, base = null, startWith = null} = {}) {
        this._controller?.abort();
        this._controller = new AbortController();
        this._stack = [];
        if (platform && (base === GITHUB_COM || base === GITLAB_COM)) {
            const methods = platform === 'github' ? githubMethods(base) : gitlabMethods(base);
            this._push(this._methodsPage(platform, base, methods));
            const token = methods.find(method => method.id === 'pat');
            if (startWith === 'pat' && token)
                this._push(this._tokenPage(platform, base, token));
        } else if (platform && base) {
            this._push(this._instancePage(platform, base));
        } else {
            this._push(this._platformPage());
        }
        if (!this._dialog.open)
            this._dialog.showModal();
    }

    get _signal() {
        return this._controller?.signal ?? null;
    }

    _push(page) {
        this._stack.push(page);
        this._show();
    }

    _pop() {
        if (this._stack.length > 1) {
            this._stack.pop();
            this._show();
        }
    }

    _show() {
        const page = this._stack.at(-1);
        this._title.textContent = page.title;
        this._back.hidden = this._stack.length < 2;
        this._body.replaceChildren(...page.nodes);
        this._say(null);
        page.focus?.focus();
    }

    /** A message under the page: a problem, or what the dialog is waiting for. */
    _say(text) {
        this._message.textContent = text ?? '';
        this._message.hidden = !text;
    }

    _failed(platform, e) {
        const text = describeError(platform, e);
        if (text)
            this._say(text);
    }

    _platformPage() {
        return {
            title: 'Connect a self-hosted instance',
            nodes: [
                element('p', {className: 'hint', text: 'Which platform does your instance run?'}),
                nextRow('GitLab self-managed', 'Browser sign-in on GitLab 17.1 or later, or a personal access token on any version',
                    () => this._push(this._instancePage('gitlab'))),
                nextRow('GitHub Enterprise Server', 'Browser sign-in with an app you register on the instance, or a personal access token',
                    () => this._push(this._instancePage('github'))),
            ],
        };
    }

    /** The self-hosted instance's address, checked before going on. */
    _instancePage(platform, prefill = '') {
        const github = platform === 'github';
        const input = element('input', {attrs: {'type': 'url', 'autocomplete': 'off', 'spellcheck': 'false',
            'placeholder': github ? 'e.g. https://github.example.com' : 'e.g. https://gitlab.example.com', 'aria-label': 'Address'}});
        input.value = prefill;
        const result = element('div', {className: 'check-result', attrs: {'role': 'status', 'hidden': ''}});
        const spinner = element('span', {className: 'spinner', attrs: {'aria-hidden': 'true', 'hidden': ''}});
        const show = (title, subtitle = '') => {
            result.replaceChildren(element('strong', {text: title}),
                ...subtitle ? [element('span', {className: 'hint', text: subtitle})] : []);
            result.hidden = false;
        };
        const check = button('Check', {primary: true});
        const run = async () => {
            const parsed = parseInstanceUrl(input.value);
            if (parsed.error) {
                show(urlErrorText(parsed.error));
                return;
            }
            if (parsed.base === GITHUB_COM || parsed.base === GITLAB_COM) {
                show(`That’s ${hostLabel(parsed.base)} itself: add it with its own button on the Accounts page.`);
                return;
            }
            if (!httpAllowed(parsed)) {
                show('Plain http:// is only for an instance on your local network. Use https://.');
                return;
            }
            const signal = this._signal;
            check.disabled = true;
            input.disabled = true;
            spinner.hidden = false;
            show(`Checking ${hostLabel(parsed.base)}…`);
            try {
                await allowInstance(parsed.base);
                const lan = parsed.scheme === 'http'
                    ? 'On your local network over plain http://: your sign-in crosses it unencrypted.' : null;
                const instance = client(platform, parsed.base);
                if (github) {
                    const meta = await instance.probeEnterprise(signal);
                    if (!meta) {
                        show('No GitHub Enterprise Server answers at this address.',
                            'Check the address. github.com and GitHub Enterprise Cloud are added with the GitHub button.');
                        return;
                    }
                    result.hidden = true;
                    this._push(this._methodsPage(platform, parsed.base, githubMethods(parsed.base),
                        [`GitHub Enterprise Server ${meta.version} found.`, lan].filter(Boolean).join(' ')));
                } else {
                    const probe = await instance.probe(signal);
                    if (!probe) {
                        show('No GitLab answers at this address.',
                            'Check the address, including the path if GitLab runs under one (e.g. /gitlab).');
                        return;
                    }
                    result.hidden = true;
                    this._push(this._methodsPage(platform, parsed.base, gitlabMethods(parsed.base, probe),
                        [probe.device ? 'GitLab found.' : 'GitLab found. Browser sign-in for apps needs GitLab 17.1 or later; use a personal access token.', lan]
                            .filter(Boolean).join(' ')));
                }
            } catch (e) {
                const text = describeError(platform, e);
                if (text)
                    show(text);
                else
                    result.hidden = true;
            } finally {
                spinner.hidden = true;
                check.disabled = false;
                input.disabled = false;
            }
        };
        check.addEventListener('click', run);
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                run();
            }
        });
        if (prefill)
            queueMicrotask(run);
        return {
            title: github ? 'GitHub Enterprise Server' : 'GitLab self-managed',
            focus: input,
            nodes: [
                element('h4', {text: 'Address'}),
                element('p', {className: 'hint', text: 'Use https://. Plain http:// works only for an instance on your local network (a private address such as 192.168.x.x), and Source Glance checks that each time it connects.'}),
                input,
                element('div', {className: 'check-row'}, [spinner, result]),
                element('div', {className: 'row-buttons'}, [check]),
            ],
        };
    }

    /** The ways to sign in, each with what it reaches. */
    _methodsPage(platform, base, methods, notice = null) {
        const name = NAMES[platform];
        const nodes = [
            element('h4', {text: 'How to sign in'}),
            element('p', {className: 'hint', text: notice ?? 'Each way reaches different repositories, as described under it.'}),
        ];
        for (const method of methods) {
            nodes.push(nextRow(method.title, method.unavailable ? `${method.note} ${method.unavailable}` : method.note,
                () => this._push(method.method === 'pat' ? this._tokenPage(platform, base, method) : this._devicePage(platform, base, method)),
                {disabled: Boolean(method.unavailable)}));
            if (method.works?.length || method.wont?.length)
                nodes.push(featureList(method));
        }
        const dotCom = base === GITHUB_COM || base === GITLAB_COM;
        return {title: dotCom ? name : `${name} · ${hostLabel(base)}`, nodes};
    }

    /** Signs in in the browser with a code; on a self-hosted instance, with your own app. */
    _devicePage(platform, base, method) {
        const gitlab = platform === 'gitlab';
        const nodes = [element('p', {className: 'hint', text: method.note})];
        let clientInput = null;
        if (method.needsClientId) {
            clientInput = element('input', {attrs: {'type': 'text', 'autocomplete': 'off', 'spellcheck': 'false',
                'aria-label': gitlab ? 'Application ID' : 'Client ID'}});
            nodes.push(element('h4', {text: 'Your application'}),
                element('p', {className: 'hint', text: gitlab
                    ? 'Register an application on your instance: name it Source Glance, untick Confidential, choose the api scope; any redirect address will do. Then paste its Application ID here.'
                    : 'Register an OAuth app on your instance with Enable Device Flow ticked; any callback address will do. Then paste its Client ID here.'}),
                linkRow('Register an application', hostLabel(base), method.registerUrl),
                element('label', {className: 'field'}, [element('span', {text: gitlab ? 'Application ID' : 'Client ID'}), clientInput]));
        }
        const codeText = element('strong', {className: 'device-code'});
        let verificationUri = null;
        const reopen = element('button', {className: 'flat', attrs: {'type': 'button', 'title': 'Open the page again',
            'aria-label': 'Open the page again'}}, [iconNode(ICONS.external)]);
        const openVerification = () => {
            if (verificationUri)
                openLink(verificationUri).catch(e => console.warn('sourceglance: link refused', e));
        };
        reopen.addEventListener('click', openVerification);
        const codeRow = element('div', {className: 'device-row', attrs: {hidden: ''}}, [
            element('span', {className: 'wizard-row-text'}, [codeText,
                element('span', {className: 'hint', text: 'Code copied. Paste it in the browser and approve. Waiting…'})]),
            reopen,
        ]);
        const start = button('Sign in', {primary: true});
        nodes.push(codeRow, element('div', {className: 'row-buttons'}, [start]));

        start.addEventListener('click', async () => {
            const clientId = method.needsClientId ? clientInput.value.trim() : method.clientId;
            if (!isValidClientId(clientId)) {
                clientInput?.classList.add('invalid');
                this._say('Paste the ID of the application you registered.');
                clientInput?.focus();
                return;
            }
            clientInput?.classList.remove('invalid');
            this._say(null);
            const signal = this._signal;
            start.disabled = true;
            if (clientInput)
                clientInput.disabled = true;
            try {
                if (method.needsClientId)
                    await allowInstance(base);
                const instance = client(platform, base);
                const code = gitlab ? await instance.requestDeviceCode(clientId, signal)
                    : await instance.requestDeviceCode(clientId, method.scope, signal);
                verificationUri = code.verificationUri;
                codeText.textContent = code.userCode;
                codeRow.hidden = false;
                copyDeviceCode(code.userCode).catch(e => console.warn('sourceglance: copying the code failed', e));
                openVerification();
                const token = await instance.waitForDeviceToken(clientId, code, signal);
                await this._finish(platform, base, method, clientId, gitlab ? token.access : token);
            } catch (e) {
                this._failed(platform, e);
            } finally {
                codeRow.hidden = true;
                start.disabled = false;
                if (clientInput)
                    clientInput.disabled = false;
            }
        });
        return {title: method.title, nodes, focus: clientInput ?? start};
    }

    /** Pastes a personal access token. */
    _tokenPage(platform, base, method) {
        const input = element('input', {attrs: {'type': 'password', 'autocomplete': 'off', 'spellcheck': 'false', 'aria-label': 'Token'}});
        const signIn = button('Sign in', {primary: true});
        const run = async () => {
            const text = input.value.trim();
            if (!text)
                return;
            this._say(null);
            signIn.disabled = true;
            input.disabled = true;
            try {
                if (!(base === GITHUB_COM || base === GITLAB_COM))
                    await allowInstance(base);
                const reference = await holdToken(base, platform, text);
                input.value = '';
                await this._finish(platform, base, method, null, reference);
            } catch (e) {
                this._failed(platform, e);
            } finally {
                signIn.disabled = false;
                input.disabled = false;
            }
        };
        signIn.addEventListener('click', run);
        input.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                run();
            }
        });
        return {
            title: method.title,
            focus: input,
            nodes: [
                element('p', {className: 'hint', text: method.note}),
                linkRow('Create a token', method.tokenHint, method.tokenUrl),
                element('label', {className: 'field'}, [element('span', {text: 'Token'}), input]),
                element('div', {className: 'row-buttons'}, [signIn]),
            ],
        };
    }

    /** Reads who signed in, saves the account and closes the dialog. */
    async _finish(platform, base, method, clientId, reference) {
        const signal = this._signal;
        const viewer = await client(platform, base).getViewer(reference, signal);
        const login = platform === 'gitlab' ? viewer.username : viewer;
        const account = await this._save({
            id: accountId(platform, base, login),
            platform,
            base,
            login,
            method: method.method,
            // The browser sign-in remembers which app it used: GitLab renews its sign-in
            // with it, and the GitHub App can't read repository files, so nothing asks it to.
            clientId: method.method === 'device' ? clientId ?? method.clientId : null,
        }, reference);
        this._dialog.close();
        this._notify(`Signed in: ${accountTitle(account)}`);
    }
}
