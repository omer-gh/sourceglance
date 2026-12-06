// Glance → Widgets, the same as Ubuntu's (src/window/pages/widgets.js, widgetCanvas.js and
// customWidget.js): the cards drawn in the window at the size they are on the desktop, in a grid
// of slots; drag a card by its header to another slot. Each card's header has Size, Remove (it
// waits under Add widget) and, on your own cards, Settings; under its list, On desktop and its
// opacity. Hidden cards, and a way to make your own, wait under Add widget. The gear under the
// cards (All widgets) holds what applies to every card: the desktop, opacity, size, where cards
// go on the desktop, Tidy up and Reset desktop positions.
//
// Ubuntu also shows your wallpaper behind the cards here, and offers a wallpaper made for them;
// macOS doesn't let the app read the wallpaper, so the area keeps Ubuntu's blue.
import {accountTitle, parseAccounts} from '@shared/accounts.js';
import {
    CUSTOM_WIDGET_KINDS,
    CUSTOM_WIDGET_RELATIONS,
    WIDGET_ARRANGEMENTS,
    WIDGET_GAP,
    WIDGET_ICONS,
    WIDGET_IDS,
    WIDGET_SIZES,
    cleanCustomWidget,
    largestCardSize,
    moveWidget,
    newCustomWidgetId,
    normalizeWidgetLayout,
    normalizeWidgets,
    parseCustomWidgets,
    scaledCardSize,
    splitFilterList,
    widgetCardSize,
    widgetGridRows,
} from '@shared/model.js';

import {CUSTOM_ICONS, CardView, cardInfo, cardTitle} from './cardView.js';
import {ICONS, element, iconNode} from './views.js';

// Rows of slots in the area, at least; more when there are more cards than fit in them.
const GRID_ROWS = 2;
// Below the cards: room for the All widgets button.
const STRIP_HEIGHT = 56;
// The On desktop row under each card's list. The card is otherwise the size it is on the
// desktop, with the same rows (card.js).
const BAR_HEIGHT = 36;
const ROW_HEIGHT = 28;
const CARD_CHROME = 64;

const SIZE_NAMES = {small: 'Small', medium: 'Medium', large: 'Large'};
const ARRANGEMENT_NAMES = {'top-right': 'Top right', 'right': 'Right', 'top': 'Top', 'left': 'Left', 'bottom': 'Bottom'};
// Each arrangement's preview: a small screen with cards where they'd go, as [x, y] on a
// 44 × 28 screen.
const ARRANGEMENT_PREVIEWS = {
    'top-right': [[30, 3], [37, 3], [30, 10], [37, 10]],
    'right': [[37, 3], [37, 10], [37, 17]],
    'top': [[11, 3], [18, 3], [25, 3], [32, 3]],
    'left': [[3, 3], [3, 10], [3, 17]],
    'bottom': [[11, 20], [18, 20], [25, 20], [32, 20]],
};
// A size's preview: a card outline [width, height] in a 22 × 16 box.
const SIZE_PREVIEWS = {small: [14, 10], medium: [18, 13], large: [22, 16]};

const save = (settings, key, value) => settings.set(key, value)
    .catch(e => console.error(`sourceglance: saving ${key} failed`, e));

function iconButton(icon, label, className = 'flat card-button') {
    return element('button', {className, attrs: {'type': 'button', 'title': label, 'aria-label': label}}, [iconNode(icon)]);
}

function preview(className, [width, height], boxes) {
    const node = element('span', {className, attrs: {'aria-hidden': 'true'}});
    node.style.width = `${width}px`;
    node.style.height = `${height}px`;
    for (const [x, y, w, h] of boxes) {
        const box = element('span');
        Object.assign(box.style, {left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px`});
        node.append(box);
    }
    return node;
}

/** Small, Medium and Large side by side; `onPick(choice)`. Returns {widget, set(choice)}. */
function sizeChoice(onPick) {
    const buttons = new Map(WIDGET_SIZES.map(choice => {
        const [w, h] = SIZE_PREVIEWS[choice];
        const button = element('button', {className: 'choice', attrs: {'type': 'button', 'aria-pressed': 'false'}}, [
            preview('size-preview', [22, 16], [[0, 16 - h, w, h]]),
            element('span', {text: SIZE_NAMES[choice]}),
        ]);
        button.addEventListener('click', () => onPick(choice));
        return [choice, button];
    }));
    return {
        widget: element('div', {className: 'choices', attrs: {role: 'group', 'aria-label': 'Size'}}, [...buttons.values()]),
        set(choice) {
            for (const [key, button] of buttons)
                button.setAttribute('aria-pressed', String(key === (buttons.has(choice) ? choice : 'medium')));
        },
    };
}

/** An opacity slider (30–100 %) with its percent; `onChange(percent)`. Returns {widget, set(percent)}. */
function opacitySlider(label, onChange) {
    const range = element('input', {attrs: {'type': 'range', 'min': '30', 'max': '100', 'step': '1', 'aria-label': label}});
    const percent = element('span', {className: 'percent'});
    const show = () => {
        percent.textContent = `${range.value}%`;
    };
    range.addEventListener('input', () => {
        show();
        onChange(Number(range.value));
    });
    return {
        widget: element('span', {className: 'opacity', attrs: {title: label}}, [iconNode(ICONS.opacity), range, percent]),
        set(value) {
            if (Number(range.value) !== value)
                range.value = String(value);
            show();
        },
    };
}

export class WidgetsPage {
    /** `root` is the page's Widgets section; `notify(text)` shows a short message. */
    constructor({root, settings, notify}) {
        this._settings = settings;
        this._notify = notify;
        this._state = null;
        this._cards = new Map();
        this._columns = 1;
        this._width = 0;
        // Saving an opacity while its slider moves, a moment after it stops.
        this._opacityTimers = new Map();

        this._slots = element('div', {className: 'widget-slots', attrs: {'aria-hidden': 'true'}});
        this._target = element('div', {className: 'widget-target', attrs: {hidden: ''}});
        this._empty = element('p', {className: 'widget-empty', text: 'Every widget is hidden. Add one from Add widget, below.', attrs: {hidden: ''}});
        this._gear = iconButton(ICONS.settings, 'All widgets', 'flat widget-gear');
        this._gear.setAttribute('aria-expanded', 'false');
        this._all = this._buildAllWidgets();
        this._area = element('div', {className: 'widget-area'}, [this._slots, this._target, this._empty, this._gear, this._all]);
        this._gear.addEventListener('click', () => this._toggleAll());
        this._add = this._buildAddWidget();
        this._dialog = element('dialog', {className: 'widget-dialog'});
        root.replaceChildren(this._area, this._add, this._dialog);

        // A click outside a card's Size menu or All widgets closes it.
        document.addEventListener('mousedown', event => {
            for (const menu of this._area.querySelectorAll('.widget-menu:not([hidden])')) {
                if (!menu.contains(event.target) && !menu.previousElementSibling?.contains(event.target) &&
                    !(menu === this._all && this._gear.contains(event.target)))
                    this._closeMenu(menu);
            }
        });
        new ResizeObserver(() => {
            const width = this._area.clientWidth;
            if (width && width !== this._width) {
                this._width = width;
                this._relayout();
            }
        }).observe(this._area);

        settings.connect(key => {
            if (key === 'custom-widgets') {
                // Names, icons and filters may have changed: build those cards again.
                for (const [id, card] of this._cards) {
                    if (card.def)
                        this._removeCard(id);
                }
                this._sync();
                this._renderAdd();
            } else if (key === 'widgets' || key === 'widget-layout') {
                this._sync();
                this._renderAdd();
            } else if (key === 'widget-opacity' || key === 'widget-opacities' || key === 'widgets-off-desktop') {
                for (const card of this._cards.values())
                    this._syncCard(card);
                this._syncAll();
            } else if (key === 'widget-size' || key === 'widget-sizes') {
                this._rebuild();
                this._syncAll();
            } else if (key === 'widget-arrangement') {
                this._syncAll();
            }
        });
        this._sync();
        this._syncAll();
        this._renderAdd();
        // "Updated N min ago" moves on.
        setInterval(() => {
            if (this._state) {
                for (const card of this._cards.values())
                    card.view.renderFooter(this._state);
            }
        }, 60 * 1000);
    }

    update(state) {
        this._state = state;
        for (const card of this._cards.values())
            card.view.render(state);
    }

    // The settings, as on Ubuntu (WidgetCanvas).

    customWidgets() {
        return parseCustomWidgets(this._settings.get('custom-widgets', []));
    }

    /** The cards in the area, in display order. */
    shown() {
        return normalizeWidgets(this._settings.get('widgets', ['summary']), this.customWidgets());
    }

    _grid() {
        return {columns: this._columns, rows: GRID_ROWS};
    }

    _layout(ids = this.shown()) {
        return normalizeWidgetLayout(this._settings.get('widget-layout', {}), ids, this._grid());
    }

    _saveLayout(layout) {
        return save(this._settings, 'widget-layout', layout);
    }

    _off() {
        return this._settings.get('widgets-off-desktop', []) ?? [];
    }

    isOnDesktop(id) {
        return !this._off().includes(id);
    }

    setOnDesktop(id, on) {
        const off = this._off().filter(other => other !== id);
        save(this._settings, 'widgets-off-desktop', on ? off : [...off, id]);
    }

    opacity(id) {
        return (this._settings.get('widget-opacities', {}) ?? {})[id] ?? this._settings.get('widget-opacity', 92);
    }

    setOpacity(id, percent) {
        clearTimeout(this._opacityTimers.get(id));
        this._opacityTimers.set(id, setTimeout(() => {
            if (percent !== this.opacity(id))
                save(this._settings, 'widget-opacities', {...this._settings.get('widget-opacities', {}), [id]: percent});
        }, 150));
    }

    sizeChoice(id) {
        return (this._settings.get('widget-sizes', {}) ?? {})[id] ?? this._settings.get('widget-size', 'medium');
    }

    setSizeChoice(id, choice) {
        if (choice !== this.sizeChoice(id))
            save(this._settings, 'widget-sizes', {...this._settings.get('widget-sizes', {}), [id]: choice});
    }

    /** One size for every card: the default, with each card's own size dropped. */
    async setAllSizeChoice(choice) {
        await save(this._settings, 'widget-sizes', {});
        await save(this._settings, 'widget-size', choice);
    }

    /** One opacity for every card: the default, with each card's own setting dropped. */
    setAllOpacity(percent) {
        clearTimeout(this._opacityTimers.get('*'));
        this._opacityTimers.set('*', setTimeout(async () => {
            await save(this._settings, 'widget-opacities', {});
            await save(this._settings, 'widget-opacity', percent);
        }, 150));
    }

    /** Puts every card shown here on the desktop, or keeps them all in the window. */
    setAllOnDesktop(on) {
        const shown = this.shown();
        const others = this._off().filter(id => !shown.includes(id));
        save(this._settings, 'widgets-off-desktop', on ? others : [...others, ...shown]);
    }

    allOnDesktop() {
        return this.shown().every(id => this.isOnDesktop(id));
    }

    async hide(id) {
        // Keep the others where they are, so hiding one doesn't shuffle the rest.
        const layout = this._layout();
        delete layout[id];
        await this._saveLayout(layout);
        await save(this._settings, 'widgets', this.shown().filter(other => other !== id));
    }

    /** Shows `id` again (or for the first time), in the first free slot. */
    async show(id) {
        const shown = normalizeWidgets([...this.shown(), id], this.customWidgets());
        await this._saveLayout(this._layout(shown));
        await save(this._settings, 'widgets', shown);
    }

    /** Back to the first free slots, in the usual order. */
    tidy() {
        this._saveLayout(normalizeWidgetLayout({}, this.shown(), this._grid()));
    }

    // The area.

    /** Medium cards' size, from the screen the window is on. */
    _size() {
        return widgetCardSize(window.screen.height, window.screen.width);
    }

    /** A card's size here: its desktop size and the On desktop row. */
    _cardSize(id) {
        const {width, height} = scaledCardSize(this._size(), this.sizeChoice(id));
        return {width, height: height + BAR_HEIGHT};
    }

    _cell() {
        const {width, height} = this._size();
        return largestCardSize(this.shown().map(id => this._cardSize(id)), {width, height: height + BAR_HEIGHT});
    }

    _removeCard(id) {
        this._cards.get(id)?.node.remove();
        this._cards.delete(id);
    }

    _rebuild() {
        for (const id of [...this._cards.keys()])
            this._removeCard(id);
        this._sync();
    }

    _sync() {
        const custom = this.customWidgets();
        const shown = this.shown();
        for (const id of [...this._cards.keys()]) {
            if (!shown.includes(id))
                this._removeCard(id);
        }
        for (const id of shown) {
            if (!this._cards.has(id)) {
                const card = this._buildCard(id, custom.find(other => other.id === id) ?? null);
                this._cards.set(id, card);
                this._area.insertBefore(card.node, this._gear);
                this._syncCard(card);
                if (this._state)
                    card.view.render(this._state);
            }
        }
        this._empty.hidden = shown.length > 0;
        this._relayout();
    }

    /** As many columns as the area's width fits; the height follows the rows. */
    _relayout() {
        const cell = this._cell();
        if (this._width)
            this._columns = Math.max(1, Math.floor((this._width - WIDGET_GAP) / (cell.width + WIDGET_GAP)));
        const rows = widgetGridRows(this._cards.size, this._grid());
        this._area.style.minWidth = `${cell.width + 2 * WIDGET_GAP}px`;
        this._area.style.height = `${WIDGET_GAP + rows * (cell.height + WIDGET_GAP) + STRIP_HEIGHT}px`;
        this._target.style.width = `${cell.width}px`;
        this._target.style.height = `${cell.height}px`;
        const layout = this._layout();
        for (const [id, [column, row]] of Object.entries(layout)) {
            const card = this._cards.get(id);
            if (card && card.node !== this._dragging)
                this._move(card.node, ...this._spotPosition(column, row, cell));
        }
        // The empty slots' outlines.
        const taken = Object.values(layout);
        const outlines = [];
        for (let row = 0; row < rows; row++) {
            for (let column = 0; column < this._columns; column++) {
                if (taken.some(([c, r]) => c === column && r === row))
                    continue;
                const slot = element('span', {className: 'widget-slot'});
                const [x, y] = this._spotPosition(column, row, cell);
                Object.assign(slot.style, {left: `${x}px`, top: `${y}px`, width: `${cell.width}px`, height: `${cell.height}px`});
                outlines.push(slot);
            }
        }
        this._slots.replaceChildren(...outlines);
    }

    _move(node, x, y) {
        node.style.left = `${x}px`;
        node.style.top = `${y}px`;
    }

    // The cards are centred across the area.
    _left(cell = this._cell()) {
        return Math.max(WIDGET_GAP, Math.round((this._width - this._columns * cell.width - (this._columns - 1) * WIDGET_GAP) / 2));
    }

    _spotPosition(column, row, cell = this._cell()) {
        return [this._left(cell) + column * (cell.width + WIDGET_GAP), WIDGET_GAP + row * (cell.height + WIDGET_GAP)];
    }

    /** One card, as on the desktop, with its header buttons and the On desktop row. */
    _buildCard(id, def) {
        const size = this._cardSize(id);
        const icon = iconNode(cardInfo(id, def).icon);
        const title = element('h3', {className: 'title', text: cardTitle(id, def)});
        const count = element('span', {className: 'count'});

        const sizeButton = iconButton(ICONS.size, 'Size');
        sizeButton.setAttribute('aria-expanded', 'false');
        const sizes = sizeChoice(choice => {
            this._closeMenu(sizeMenu);
            this.setSizeChoice(id, choice);
        });
        const sizeMenu = element('div', {className: 'widget-menu size-menu', attrs: {hidden: ''}},
            [element('h4', {text: 'Size'}), sizes.widget]);
        sizeButton.addEventListener('click', () => {
            sizes.set(this.sizeChoice(id));
            this._toggleMenu(sizeMenu, sizeButton);
        });
        const remove = iconButton(ICONS.trash, 'Remove from this area. It waits under Add widget.');
        remove.addEventListener('click', () => this.hide(id));
        const buttons = [sizeButton, sizeMenu, remove];
        if (def) {
            const edit = iconButton(ICONS.settings, 'Widget settings: name, icon and filters');
            edit.addEventListener('click', () => this._openCustom(def));
            buttons.push(edit);
        }
        const header = element('header', {className: 'header', attrs: {title: 'Drag to move'}},
            [icon, title, ...buttons, count]);

        const body = element('div', {className: 'body'});
        const footer = element('footer', {className: 'footer'});

        // On desktop, then the opacity slider.
        const desktopIcon = iconNode(ICONS.desktop);
        const desktop = element('button', {className: 'flat desktop-toggle', attrs: {'type': 'button', 'aria-pressed': 'true'}},
            [desktopIcon, element('span', {text: 'On desktop'})]);
        desktop.addEventListener('click', () => this.setOnDesktop(id, !this.isOnDesktop(id)));
        const node = element('section', {className: 'widget-card', attrs: {'aria-label': cardTitle(id, def)}});
        const opacity = opacitySlider('Opacity', percent => {
            node.style.opacity = String(percent / 100);
            this.setOpacity(id, percent);
        });
        const bar = element('div', {className: 'bar'}, [desktop, opacity.widget]);
        node.append(header, body, footer, bar);
        node.style.width = `${size.width}px`;
        node.style.height = `${size.height}px`;

        const view = new CardView({id, def, count, body, footer,
            // What fits, keeping a row for "N more".
            maxRows: () => Math.max(1, Math.floor((size.height - BAR_HEIGHT - CARD_CHROME) / ROW_HEIGHT) - 1),
            repos: () => this._settings.get('repositories', []) ?? []});
        const card = {id, def, node, view, desktop, desktopIcon, opacity};
        this._drag(card, header);
        return card;
    }

    /** Shows a card's On desktop and opacity as the settings have them. */
    _syncCard(card) {
        const on = this.isOnDesktop(card.id);
        card.desktop.setAttribute('aria-pressed', String(on));
        card.desktop.title = on ? 'On the desktop too. Click to keep it in this window only.'
            : 'Only in this window. Click to show it on the desktop too.';
        const url = on ? ICONS.desktop : ICONS.desktopOff;
        card.desktopIcon.style.maskImage = `url("${url}")`;
        card.desktopIcon.style.webkitMaskImage = `url("${url}")`;
        const percent = this.opacity(card.id);
        card.opacity.set(percent);
        card.node.style.opacity = String(percent / 100);
    }

    // Dragging by the header: the card follows the pointer, the slot it will land in shows under
    // it, and on release it snaps there (swapping with a card already there).
    _drag(card, header) {
        let start = null;
        const cell = () => this._cell();
        const step = () => [cell().width + WIDGET_GAP, cell().height + WIDGET_GAP];
        const rows = () => widgetGridRows(this._cards.size, this._grid());
        const spotUnder = (x, y) => [(x - this._left()) / step()[0], (y - WIDGET_GAP) / step()[1]];
        const clampedSpot = ([column, row]) => [
            Math.min(Math.max(Math.round(column), 0), this._columns - 1),
            Math.min(Math.max(Math.round(row), 0), rows() - 1),
        ];
        const position = () => [parseFloat(card.node.style.left) || 0, parseFloat(card.node.style.top) || 0];
        header.addEventListener('pointerdown', event => {
            if (event.button !== 0 || event.target.closest('button, .widget-menu'))
                return;
            event.preventDefault();
            header.setPointerCapture(event.pointerId);
            start = {pointer: [event.clientX, event.clientY], card: position()};
            this._dragging = card.node;
            card.node.classList.add('dragging');
        });
        header.addEventListener('pointermove', event => {
            if (!start)
                return;
            const x = Math.min(Math.max(start.card[0] + event.clientX - start.pointer[0], 0),
                Math.max(0, this._width - cell().width));
            const y = Math.min(Math.max(start.card[1] + event.clientY - start.pointer[1], 0),
                WIDGET_GAP + rows() * step()[1] - cell().height);
            this._move(card.node, x, y);
            this._move(this._target, ...this._spotPosition(...clampedSpot(spotUnder(x, y))));
            this._target.hidden = false;
        });
        const end = async () => {
            if (!start)
                return;
            start = null;
            this._target.hidden = true;
            card.node.classList.remove('dragging');
            const [x, y] = position();
            this._dragging = null;
            await this._saveLayout(moveWidget(this._layout(), card.id, spotUnder(x, y), this._grid()));
            // Also when nothing changed, so the card snaps back.
            this._relayout();
        };
        header.addEventListener('pointerup', end);
        header.addEventListener('pointercancel', end);
    }

    _toggleMenu(menu, button) {
        if (menu.hidden) {
            for (const other of this._area.querySelectorAll('.widget-menu:not([hidden])'))
                this._closeMenu(other);
            menu.hidden = false;
            button.setAttribute('aria-expanded', 'true');
            menu._button = button;
        } else {
            this._closeMenu(menu);
        }
    }

    _closeMenu(menu) {
        menu.hidden = true;
        menu._button?.setAttribute('aria-expanded', 'false');
    }

    _toggleAll() {
        this._syncAll();
        this._toggleMenu(this._all, this._gear);
    }

    /**
     * All widgets, under the gear: every card on or off the desktop, one opacity and size for
     * all, where cards go on the desktop, Tidy up and Reset desktop positions.
     */
    _buildAllWidgets() {
        const desktop = element('input', {className: 'switch', attrs: {'type': 'checkbox', 'role': 'switch',
            'aria-label': 'On desktop', 'title': 'Show every widget on the desktop too, or keep them all in this window'}});
        desktop.addEventListener('change', () => this.setAllOnDesktop(desktop.checked));
        const opacity = opacitySlider('Opacity of every widget', percent => {
            for (const card of this._cards.values())
                card.node.style.opacity = String(percent / 100);
            this.setAllOpacity(percent);
        });
        const sizes = sizeChoice(choice => this.setAllSizeChoice(choice));
        const arrangements = new Map(WIDGET_ARRANGEMENTS.map(arrangement => {
            const button = element('button', {className: 'choice', attrs: {'type': 'button', 'aria-pressed': 'false',
                'title': 'Where widgets you haven’t moved go on the desktop'}}, [
                preview('arrangement-preview', [44, 28], ARRANGEMENT_PREVIEWS[arrangement].map(([x, y]) => [x, y, 5, 4])),
                element('span', {text: ARRANGEMENT_NAMES[arrangement]}),
            ]);
            button.addEventListener('click', () => save(this._settings, 'widget-arrangement', arrangement));
            return [arrangement, button];
        }));
        const tidy = element('button', {text: 'Tidy up', attrs: {type: 'button', title: 'Put the widgets here back in order, top left first'}});
        tidy.addEventListener('click', () => this.tidy());
        const reset = element('button', {text: 'Reset desktop positions',
            attrs: {type: 'button', title: 'Put every card dragged on the desktop back in the arrangement'}});
        reset.addEventListener('click', async () => {
            this._closeMenu(this._all);
            await save(this._settings, 'widget-positions', {});
            this._notify('Cards moved back');
        });
        const row = (icon, label, control) => element('div', {className: 'menu-row'},
            [iconNode(icon), element('span', {className: 'label', text: label}), control]);
        this._allControls = {desktop, opacity, sizes, arrangements};
        return element('div', {className: 'widget-menu all-widgets', attrs: {'hidden': '', 'role': 'dialog', 'aria-label': 'All widgets'}}, [
            element('h4', {text: 'All widgets'}),
            element('h5', {text: 'Desktop'}),
            row(ICONS.desktop, 'On desktop', desktop),
            row(ICONS.opacity, 'Opacity', opacity.widget),
            row(ICONS.size, 'Size', sizes.widget),
            element('div', {className: 'choices arrangements', attrs: {'role': 'group', 'aria-label': 'Where widgets go on the desktop'}},
                [...arrangements.values()]),
            element('div', {className: 'row-buttons'}, [tidy, reset]),
        ]);
    }

    _syncAll() {
        const {desktop, opacity, sizes, arrangements} = this._allControls;
        desktop.checked = this.allOnDesktop();
        opacity.set(this._settings.get('widget-opacity', 92));
        sizes.set(this._settings.get('widget-size', 'medium'));
        const chosen = this._settings.get('widget-arrangement', 'top-right');
        for (const [arrangement, button] of arrangements)
            button.setAttribute('aria-pressed', String(arrangement === (arrangements.has(chosen) ? chosen : 'top-right')));
    }

    /** Add widget: hidden cards as small cards with a + button, then Custom widget. */
    _buildAddWidget() {
        const chevron = iconNode(ICONS.chevron);
        chevron.classList.add('chevron');
        this._hiddenCount = element('span', {className: 'hint count'});
        const header = element('button', {className: 'flat add-header', attrs: {'type': 'button', 'aria-expanded': 'false'}},
            [chevron, iconNode(ICONS.widgetCustom), element('span', {className: 'label', text: 'Add widget'}), this._hiddenCount]);
        this._tiles = element('div', {className: 'tiles-grid', attrs: {hidden: ''}});
        header.addEventListener('click', () => this._expandAdd(this._tiles.hidden));
        this._addHeader = header;
        return element('div', {className: 'card add-widget'}, [header, this._tiles]);
    }

    _expandAdd(open) {
        this._tiles.hidden = !open;
        this._addHeader.setAttribute('aria-expanded', String(open));
    }

    _renderAdd() {
        const shown = this.shown();
        const defs = this.customWidgets();
        const hidden = [...WIDGET_IDS.map(id => [id, null]), ...defs.map(def => [def.id, def])]
            .filter(([id]) => !shown.includes(id));
        const tiles = hidden.map(([id, def]) => {
            const info = cardInfo(id, def);
            const add = iconButton(ICONS.add, 'Add to the widget area', 'add-button');
            add.addEventListener('click', async () => {
                await this.show(id);
                this._expandAdd(false);
            });
            return element('div', {className: 'mini-card', attrs: {title: info.subtitle}}, [
                element('div', {className: 'mini-header'}, [iconNode(info.icon), element('span', {className: 'title', text: info.title}), add]),
                ...[0.7, 1, 0.5].map(share => {
                    const line = element('span', {className: 'mini-line'});
                    line.style.width = `${Math.round(110 * share)}px`;
                    return line;
                }),
            ]);
        });
        const custom = element('button', {className: 'custom-tile', attrs: {type: 'button', title: 'Make your own widget from filters'}},
            [iconNode(ICONS.widgetCustom), element('span', {text: 'Custom widget…'})]);
        custom.addEventListener('click', () => this._openCustom(null));
        this._tiles.replaceChildren(...tiles, custom);
        this._hiddenCount.textContent = hidden.length ? `${hidden.length} hidden` : '';
    }

    /** Makes a card of your own from filters, or changes or deletes one (`def`). */
    _openCustom(def) {
        const editing = Boolean(def);
        const dialog = this._dialog;
        const field = (label, control, hint = '') => element('label', {className: 'field'},
            [element('span', {text: label}), control, ...hint ? [element('small', {className: 'hint', text: hint})] : []]);
        const input = value => {
            const box = element('input', {attrs: {type: 'text', spellcheck: 'false', autocomplete: 'off'}});
            box.value = value;
            return box;
        };
        const select = (options, value) => {
            const box = element('select', {}, options.map(([key, label]) => element('option', {text: label, attrs: {value: key}})));
            box.value = value;
            return box;
        };

        const name = input(def?.name ?? '');
        name.maxLength = 40;
        let icon = def?.icon ?? 'app';
        const icons = Object.keys(WIDGET_ICONS).map(key => {
            const button = element('button', {className: 'icon-choice', attrs: {'type': 'button', 'aria-label': key,
                'aria-pressed': String(key === icon)}}, [iconNode(CUSTOM_ICONS[key])]);
            button.addEventListener('click', () => {
                icon = key;
                for (const other of iconRow.children)
                    other.setAttribute('aria-pressed', String(other === button));
            });
            return button;
        });
        const iconRow = element('div', {className: 'icon-choices', attrs: {role: 'group', 'aria-label': 'Icon'}}, icons);
        const kind = select([['issues', 'Issues'], ['prs', 'Pull requests'], ['boards', 'Project drafts']], def?.kind ?? 'issues');
        const accounts = parseAccounts(this._settings.get('accounts', []));
        const account = select([['', 'All accounts'], ...accounts.map(entry => [entry.id, accountTitle(entry)])], def?.account ?? '');
        const relation = select([['any', 'Assigned to you or awaiting your review'], ['assigned', 'Assigned to you'],
            ['review', 'Awaiting your review']], def?.relation ?? 'any');
        const repos = input((def?.repos ?? []).join(', '));
        const labels = input((def?.labels ?? []).join(', '));
        const words = input(def?.words ?? '');

        const relationField = field('Pull requests', relation);
        const reposField = field('Repositories, as owner/name', repos);
        const labelsField = field('Labels', labels);
        // Pull requests can be filtered by why they're yours; drafts only by their words.
        const showFields = () => {
            relationField.hidden = kind.value !== 'prs';
            reposField.hidden = kind.value === 'boards';
            labelsField.hidden = kind.value === 'boards';
        };
        kind.addEventListener('change', showFields);
        showFields();

        const cancel = element('button', {text: 'Cancel', attrs: {type: 'button'}});
        cancel.addEventListener('click', () => dialog.close());
        const saveButton = element('button', {className: 'primary', text: editing ? 'Save' : 'Create', attrs: {type: 'submit'}});
        const checkName = () => {
            saveButton.disabled = name.value.trim() === '';
        };
        name.addEventListener('input', checkName);
        checkName();

        const form = element('form', {attrs: {method: 'dialog'}}, [
            element('div', {className: 'dialog-header'}, [cancel, element('h3', {text: editing ? 'Edit widget' : 'New widget'}), saveButton]),
            element('div', {className: 'dialog-body'}, [
                field('Name', name),
                element('div', {className: 'field'}, [element('span', {text: 'Icon'}), iconRow]),
                element('h4', {text: 'Shows'}),
                field('Kind', kind),
                field('Account', account),
                relationField,
                element('h4', {text: 'Filters'}),
                element('p', {className: 'hint', text: 'Separate entries with commas or spaces. Leave a filter empty to match anything.'}),
                reposField,
                labelsField,
                field('Search words', words),
            ]),
        ]);
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const widgets = this.customWidgets();
            const chosen = CUSTOM_WIDGET_KINDS.includes(kind.value) ? kind.value : 'issues';
            const next = cleanCustomWidget({
                id: def?.id ?? newCustomWidgetId(widgets.map(other => other.id)),
                name: name.value,
                icon,
                kind: chosen,
                account: account.value,
                relation: chosen === 'prs' && CUSTOM_WIDGET_RELATIONS.includes(relation.value) ? relation.value : 'any',
                repos: chosen === 'boards' ? [] : splitFilterList(repos.value),
                labels: chosen === 'boards' ? [] : splitFilterList(labels.value),
                words: words.value,
            });
            if (!next)
                return;
            const list = editing ? widgets.map(other => (other.id === next.id ? next : other)) : [...widgets, next];
            await save(this._settings, 'custom-widgets', list.map(entry => JSON.stringify(entry)));
            if (!editing)
                await this.show(next.id);
            this._notify(editing ? 'Widget saved' : 'Widget created');
            dialog.close();
        });

        if (editing) {
            const remove = element('button', {className: 'danger', text: 'Delete widget', attrs: {type: 'button'}});
            const confirm = element('div', {className: 'confirm', attrs: {hidden: ''}}, [
                element('p', {}, [element('strong', {text: `Delete “${def.name}”?`}),
                    ' The widget and its filters are removed from the window and the desktop. Your issues and pull requests aren’t touched.']),
            ]);
            const no = element('button', {text: 'Cancel', attrs: {type: 'button'}});
            const yes = element('button', {className: 'danger', text: 'Delete', attrs: {type: 'button'}});
            confirm.append(element('div', {className: 'row-buttons'}, [no, yes]));
            remove.addEventListener('click', () => {
                confirm.hidden = false;
            });
            no.addEventListener('click', () => {
                confirm.hidden = true;
            });
            yes.addEventListener('click', async () => {
                const without = list => (list ?? []).filter(id => id !== def.id);
                const opacities = {...this._settings.get('widget-opacities', {})};
                delete opacities[def.id];
                const sizes = {...this._settings.get('widget-sizes', {})};
                delete sizes[def.id];
                const positions = {...this._settings.get('widget-positions', {})};
                delete positions[def.id];
                await save(this._settings, 'widgets', without(this._settings.get('widgets', ['summary'])));
                await save(this._settings, 'widgets-off-desktop', without(this._off()));
                await save(this._settings, 'widget-opacities', opacities);
                await save(this._settings, 'widget-sizes', sizes);
                await save(this._settings, 'widget-positions', positions);
                await save(this._settings, 'custom-widgets', this.customWidgets()
                    .filter(other => other.id !== def.id).map(entry => JSON.stringify(entry)));
                this._notify('Widget deleted');
                dialog.close();
            });
            form.querySelector('.dialog-body').append(element('div', {className: 'danger-zone'}, [remove, confirm]));
        }

        dialog.replaceChildren(form);
        dialog.showModal();
        name.focus();
    }
}
