// An item's preview, in a panel at the window's right, as on Ubuntu (WindowActions.preview()
// in src/window/actions.js): its description, which you can edit, then its comments (read
// only) and a box to add one. Drafts show only their description. Descriptions and comments
// are drawn Markdown (markdownView.js); changes go through Actions, as the item's account.
import {accountForItem} from '@shared/accounts.js';
import {itemKey, itemRef, relativeTime} from '@shared/model.js';
import {bodyRequests, commentRequests, isSafeLink} from '@shared/requests.js';

import {markdownEditor, markdownNode} from './markdownView.js';
import {openLink} from './platform/tauri.js';
import {ICONS, element, iconNode} from './views.js';

function open(url) {
    if (isSafeLink(url))
        openLink(url).catch(e => console.warn('sourceglance: link refused', e));
}

function ago(text) {
    const date = new Date(text);
    if (Number.isNaN(date.getTime()))
        return '';
    const {unit, value} = relativeTime(date);
    if (unit === 'now')
        return 'just now';
    if (unit === 'minute')
        return `${value} min ago`;
    return `${value} ${unit}${value === 1 ? '' : 's'} ago`;
}

function avatar(name) {
    return element('span', {className: 'avatar', attrs: {'aria-hidden': 'true'}}, [(name || '?').slice(0, 2).toUpperCase()]);
}

function reactions(list) {
    return element('div', {className: 'reactions'}, list.map(({emoji, count}) => element('span', {text: `${emoji} ${count}`})));
}

/** An item's icon, its kind's name and colour, as in the lists. */
function kind(item) {
    if (item.kind === 'draft')
        return {icon: ICONS.draft, name: 'Draft', className: 'state-draft'};
    if (item.kind === 'pr')
        return {icon: ICONS.pr, name: item.platform === 'gitlab' ? 'Merge request' : 'Pull request', className: 'state-pr'};
    return {icon: ICONS.issue, name: 'Issue', className: 'state-open'};
}

export class Preview {
    /** `panel` is the aside, with `icon`, `title`, `subtitle`, `body` and `close` inside it. */
    constructor({panel, icon, title, subtitle, body, close, actions, accounts}) {
        this._panel = panel;
        this._icon = icon;
        this._title = title;
        this._subtitle = subtitle;
        this._body = body;
        this._actions = actions;
        this._accounts = accounts;
        this._owner = null;
        close.addEventListener('click', () => this.hide());
        panel.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !event.target.closest('textarea'))
                this.hide();
        });
    }

    isOpen() {
        return this._owner !== null;
    }

    isFor(key) {
        return this._owner === key;
    }

    hide() {
        this._owner = null;
        this._panel.hidden = true;
        this._body.replaceChildren();
    }

    /** Working with another item than the one shown closes the panel. */
    leave(item) {
        if (this.isOpen() && !this.isFor(itemKey(item)))
            this.hide();
    }

    async show(item) {
        const owner = itemKey(item);
        this._owner = owner;
        const {icon, name, className} = kind(item);
        const iconNodeEl = iconNode(icon);
        iconNodeEl.classList.add(className);
        iconNodeEl.title = name;
        this._icon.replaceChildren(iconNodeEl);
        this._title.textContent = item.kind === 'draft' ? item.title : `${itemRef(item)} ${item.title}`;
        this._subtitle.textContent = item.kind === 'draft' ? name : `${name} · ${item.repo}`;
        this._body.replaceChildren(element('p', {className: 'hint loading', text: 'Loading…'}));
        this._panel.hidden = false;
        const details = await this._actions.details(item);
        // Another item's preview may have replaced this one meanwhile, or it was closed.
        if (!this.isFor(owner))
            return;
        if (!details) {
            this.hide();
            return;
        }
        this._body.replaceChildren(...this._content(item, details));
    }

    _content(item, details) {
        const reload = () => this.show(item);
        const content = element('div', {className: 'preview-content'});

        // The description: shown, or the editor while editing.
        const by = details.author ? `Description · opened by ${details.author}` : 'Description';
        const edit = element('button', {className: 'flat', attrs: {type: 'button', title: 'Edit the description'}},
            [iconNode(ICONS.draft), element('span', {text: 'Edit'})]);
        const heading = element('div', {className: 'section-title'}, [element('h3', {text: by}), edit]);
        const shown = element('div', {}, [details.body ? markdownNode(details.body, open)
            : element('p', {className: 'hint', text: 'No description'})]);
        if (details.reactions.length)
            shown.append(reactions(details.reactions));
        let save = null;
        const editor = markdownEditor({text: details.body, rows: 12, label: 'Description', onSubmit: () => save()});
        const cancel = element('button', {text: 'Cancel', attrs: {type: 'button'}});
        const saveButton = element('button', {className: 'primary', text: 'Save', attrs: {type: 'button'}});
        const editing = element('div', {className: 'editing', attrs: {hidden: ''}}, [editor.widget,
            element('div', {className: 'row-buttons'}, [cancel, saveButton])]);
        edit.addEventListener('click', () => {
            editor.textarea.value = details.body;
            shown.hidden = true;
            edit.hidden = true;
            editing.hidden = false;
            editor.focus();
        });
        cancel.addEventListener('click', () => {
            shown.hidden = false;
            edit.hidden = false;
            editing.hidden = true;
        });
        save = async () => {
            const requests = bodyRequests(item, editor.textarea.value);
            if (requests.length === 0)
                return;
            saveButton.disabled = true;
            if (await this._actions.send(item, requests, 'Description saved'))
                reload();
            else
                saveButton.disabled = false;
        };
        saveButton.addEventListener('click', () => save());
        content.append(heading, shown, editing);

        if (item.kind === 'draft')
            return [content];

        // Comments, oldest first, then the box to add one.
        const count = details.comments.length + details.more;
        content.append(element('hr'), element('div', {className: 'section-title'},
            [element('h3', {text: `${count} comment${count === 1 ? '' : 's'}`})]));
        for (const comment of details.comments) {
            const author = comment.author ?? 'Someone';
            content.append(element('article', {className: 'comment'}, [avatar(author), element('div', {className: 'comment-body'}, [
                element('div', {className: 'meta'}, [element('strong', {text: author}),
                    element('small', {className: 'hint', text: comment.createdAt ? ago(comment.createdAt) : ''})]),
                markdownNode(comment.body ?? '', open),
                ...comment.reactions.length ? [reactions(comment.reactions)] : [],
            ])]));
        }
        if (details.more > 0 && item.url) {
            const more = element('button', {className: 'flat', text: `${details.more} more comment${details.more === 1 ? '' : 's'} in the browser`,
                attrs: {type: 'button'}});
            more.addEventListener('click', () => open(item.url));
            content.append(more);
        }

        let post = null;
        const composer = markdownEditor({rows: 3, label: 'Comment', placeholder: 'Write a comment (Markdown)',
            onSubmit: () => post(), onInput: text => {
                postButton.disabled = commentRequests(item, text).length === 0;
            }});
        const postButton = element('button', {className: 'primary', text: 'Comment', attrs: {type: 'button', title: '⌘Return'}});
        postButton.disabled = true;
        post = async () => {
            const requests = commentRequests(item, composer.textarea.value);
            if (requests.length === 0)
                return;
            postButton.disabled = true;
            if (await this._actions.send(item, requests, 'Comment posted'))
                reload();
            else
                postButton.disabled = false;
        };
        postButton.addEventListener('click', () => post());
        // Your avatar beside the box, like a comment of your own.
        const me = this._accounts().find(account => account.id === accountForItem(item))?.login ?? '';
        const footer = element('div', {className: 'composer'}, [
            element('div', {className: 'compose'}, [avatar(me), composer.widget]),
            element('div', {className: 'row-buttons'}, [postButton]),
        ]);
        return [content, footer];
    }
}
