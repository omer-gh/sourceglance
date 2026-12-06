// One desktop card (its window is card.html?id=…), drawn like an Ubuntu widget
// (src/lib/widgets.js): a header to drag it by, with the list's count; the list, as many rows as
// fit; and when it was last updated (cardView.js). It shows what the popover's Store loads.
import {WIDGET_IDS, parseCustomWidgets} from '@shared/model.js';

import {CardView, cardInfo, cardTitle} from './cardView.js';
import {Settings, cardDragStarted} from './platform/tauri.js';
import {Store} from './store.js';

const $ = name => document.getElementById(name);
const id = new URLSearchParams(location.search).get('id') ?? '';

// A row's height and the rest of a card (header, footer), as on Ubuntu, to work out how many
// rows fit.
const ROW_HEIGHT = 28;
const CARD_CHROME = 64;

const settings = await new Settings().load();
const store = new Store(settings, {follow: true});

let card = null;

/** Sets the card up from the settings: its title, icon and opacity. */
function setUp() {
    const def = parseCustomWidgets(settings.get('custom-widgets', [])).find(other => other.id === id) ?? null;
    if (!def && !WIDGET_IDS.includes(id)) {
        $('card').hidden = true;
        card = null;
        return;
    }
    card = new CardView({id, def, count: $('count'), body: $('body'), footer: $('footer'),
        maxRows: () => Math.max(1, Math.floor((window.innerHeight - CARD_CHROME) / ROW_HEIGHT) - 1),
        repos: () => settings.get('repositories', []) ?? []});
    $('title').textContent = cardTitle(id, def);
    const {icon} = cardInfo(id, def);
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
setInterval(() => card?.renderFooter(store.state), 60 * 1000);

setUp();
await store.start();
