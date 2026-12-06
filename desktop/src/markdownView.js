// Markdown in the window, as on Ubuntu (src/window/actions.js): descriptions and comments drawn
// from markdown.js's blocks (headings, paragraphs, lists, quotes, code, tables), and a small
// editor with a formatting toolbar. Text from GitHub or GitLab is never used as HTML: the
// inline markup markdown.js makes is read as XML and only its b, i, s, tt and a tags are kept,
// everything else stays text.
import {applyFormat, inlineMarkup, markdownBlocks} from '@shared/markdown.js';

import {ICONS, element, iconNode} from './views.js';

const INLINE_TAGS = {b: 'strong', i: 'em', s: 's', tt: 'code'};

function inlineNodes(source, open) {
    const markup = inlineMarkup(source);
    const doc = new DOMParser().parseFromString(`<root>${markup}</root>`, 'application/xml');
    if (doc.querySelector('parsererror'))
        return [document.createTextNode(source)];
    const convert = node => {
        if (node.nodeType === Node.TEXT_NODE)
            return [document.createTextNode(node.nodeValue)];
        if (node.nodeType !== Node.ELEMENT_NODE)
            return [];
        const children = [...node.childNodes].flatMap(convert);
        const name = node.nodeName.toLowerCase();
        if (INLINE_TAGS[name])
            return [element(INLINE_TAGS[name], {}, children)];
        if (name === 'a') {
            const href = node.getAttribute('href') ?? '';
            const link = element('a', {attrs: {href: '#', title: href}}, children);
            link.addEventListener('click', event => {
                event.preventDefault();
                open(href);
            });
            return [link];
        }
        return children;
    };
    return [...doc.documentElement.childNodes].flatMap(convert);
}

function blockNodes(blocks, open) {
    return blocks.map(block => {
        switch (block.type) {
        case 'heading':
            return element(block.level <= 2 ? 'h4' : 'h5', {}, inlineNodes(block.text, open));
        case 'code':
            return element('pre', {}, [element('code', {text: block.text})]);
        case 'rule':
            return element('hr');
        case 'quote':
            return element('blockquote', {}, blockNodes(block.blocks, open));
        case 'list':
            return element('ul', {className: 'md-list'}, block.items.map(item => {
                const line = element('li', {}, [element('span', {className: 'marker', text: item.marker}),
                    element('span', {}, inlineNodes(item.text, open))]);
                line.style.marginLeft = `${item.depth * 18}px`;
                return line;
            }));
        case 'table':
            return element('div', {className: 'md-table'}, [element('table', {}, block.rows.map((cells, row) =>
                element('tr', {}, cells.map(cell => element(row === 0 ? 'th' : 'td', {}, inlineNodes(cell, open))))))]);
        default:
            return element('p', {}, inlineNodes(block.text ?? '', open));
        }
    });
}

/** `text` (Markdown) drawn; links open through `open(url)`, which checks them. */
export function markdownNode(text, open) {
    return element('div', {className: 'markdown'}, blockNodes(markdownBlocks(text ?? ''), open));
}

// A string offset in code points (as applyFormat counts) and back to UTF-16 units.
const toPoints = (text, units) => [...text.slice(0, units)].length;
const toUnits = (text, points) => [...text].slice(0, points).join('').length;

const TOOLS = [
    ['bold', ICONS.bold, 'Bold (⌘B)'],
    ['italic', ICONS.italic, 'Italic (⌘I)'],
    ['strike', ICONS.strike, 'Strikethrough'],
    ['code', ICONS.code, 'Inline code'],
    null,
    ['bullet', ICONS.bulletList, 'Bulleted list'],
    ['number', ICONS.numberList, 'Numbered list'],
    ['quote', ICONS.quote, 'Quote'],
    ['codeBlock', ICONS.codeBlock, 'Code block'],
];

/**
 * A small Markdown editor: a formatting toolbar over the text, with ⌘B, ⌘I and ⌘Return (runs
 * `onSubmit`). `onInput(text)` runs on every change. Returns {widget, textarea, focus()}.
 */
export function markdownEditor({text = '', rows = 6, label, placeholder = '', onSubmit = null, onInput = null}) {
    const textarea = element('textarea', {attrs: {'rows': String(rows), 'aria-label': label, placeholder, 'spellcheck': 'true'}});
    textarea.value = text;
    const changed = () => onInput?.(textarea.value);
    const format = name => {
        const value = textarea.value;
        const start = toPoints(value, textarea.selectionStart);
        const end = toPoints(value, textarea.selectionEnd);
        const selected = start !== end;
        const result = applyFormat(value, start, end, name);
        textarea.focus();
        // Through the edit commands where they work, so Undo takes the change back.
        textarea.select();
        if (!document.execCommand('insertText', false, result.text))
            textarea.value = result.text;
        // Keep a selection selected; with none, the cursor goes after the new marks.
        const caret = selected || result.start === result.end ? result.start : result.end;
        textarea.setSelectionRange(toUnits(result.text, selected ? result.start : caret),
            toUnits(result.text, selected ? result.end : caret));
        changed();
    };
    const toolbar = element('div', {className: 'md-toolbar', attrs: {'role': 'toolbar', 'aria-label': 'Formatting'}},
        TOOLS.map(tool => {
            if (!tool)
                return element('span', {className: 'divider'});
            const [name, icon, tip] = tool;
            const button = element('button', {className: 'flat', attrs: {'type': 'button', 'title': tip, 'aria-label': tip}}, [iconNode(icon)]);
            // Keep the text's selection while clicking.
            button.addEventListener('mousedown', event => event.preventDefault());
            button.addEventListener('click', () => format(name));
            return button;
        }));
    textarea.addEventListener('input', changed);
    textarea.addEventListener('keydown', event => {
        if (!(event.metaKey || event.ctrlKey))
            return;
        const key = event.key.toLowerCase();
        if (key === 'enter')
            onSubmit?.();
        else if (key === 'b')
            format('bold');
        else if (key === 'i')
            format('italic');
        else
            return;
        event.preventDefault();
    });
    return {widget: element('div', {className: 'md-editor'}, [toolbar, textarea]), textarea, focus: () => textarea.focus()};
}
