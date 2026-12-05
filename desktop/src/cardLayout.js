// Which desktop cards show and where, worked out the same way as the Ubuntu widgets
// (src/lib/widgets.js): the cards in the window's order, less the ones kept off the desktop;
// each card's size from the main display; a card you dragged where you left it, and the others
// in the chosen arrangement on the main display.
//
// Spots are kept in points from the top left of the main display, so a card dragged onto
// another display stays on that display. While that display isn't connected the card waits in
// the arrangement on the main display, and goes back when the display does.
import {
    clampWidgetPosition,
    defaultWidgetPositions,
    largestCardSize,
    normalizeWidgetLayout,
    normalizeWidgets,
    parseCustomWidgets,
    scaledCardSize,
    widgetCardSize,
    widgetOrder,
} from '@shared/model.js';

/** Settings that change which cards show, or where. */
export const CARD_PLACE_KEYS = new Set([
    'widgets', 'widgets-off-desktop', 'custom-widgets', 'widget-layout', 'widget-size',
    'widget-sizes', 'widget-positions', 'widget-arrangement', 'bar-enabled',
]);

/** The cards on the desktop, in the window's order. */
export function desktopCards(settings) {
    const custom = parseCustomWidgets(settings.get('custom-widgets', []));
    const shown = normalizeWidgets(settings.get('widgets', ['summary']), custom);
    const off = settings.get('widgets-off-desktop', []) ?? [];
    return widgetOrder(normalizeWidgetLayout(settings.get('widget-layout', {}), shown))
        .filter(id => !off.includes(id));
}

/** A card's size: the main display's medium size, scaled to the card's own size or widget-size. */
export function cardSize(settings, display, id = null) {
    const size = widgetCardSize(display.height, display.width);
    if (!id)
        return size;
    return scaledCardSize(size, (settings.get('widget-sizes', {}) ?? {})[id] ?? settings.get('widget-size', 'medium'));
}

const inside = (point, rect) => point.x >= rect.x && point.x < rect.x + rect.width &&
    point.y >= rect.y && point.y < rect.y + rect.height;

/**
 * Every desktop card's {id, x, y, width, height}, given the displays (from Rust's `displays`
 * command). None while the Top bar is off.
 */
export function cardPlaces(settings, displays) {
    if (settings.get('bar-enabled', true) === false || displays.length === 0)
        return [];
    const main = displays.find(display => display.primary) ?? displays[0];
    const ids = desktopCards(settings);
    const saved = settings.get('widget-positions', {}) ?? {};
    const sizes = new Map(ids.map(id => [id, cardSize(settings, main, id)]));

    // A saved spot counts while the middle of the card is on a connected display.
    const displayOf = id => {
        const spot = saved[id];
        if (!Array.isArray(spot))
            return null;
        const size = sizes.get(id);
        const middle = {x: spot[0] + size.width / 2, y: spot[1] + size.height / 2};
        return displays.find(display => inside(middle, display)) ?? null;
    };
    const unmoved = ids.filter(id => !displayOf(id));
    const unmovedSizes = unmoved.map(id => sizes.get(id));
    const defaults = defaultWidgetPositions(main.work, unmoved.length,
        settings.get('widget-arrangement', 'top-right'), largestCardSize(unmovedSizes, cardSize(settings, main)),
        unmovedSizes);

    return ids.map(id => {
        const size = sizes.get(id);
        const display = displayOf(id);
        const spot = display ? {x: saved[id][0], y: saved[id][1]} : defaults[unmoved.indexOf(id)];
        const {x, y} = clampWidgetPosition(spot, (display ?? main).work, size);
        return {id, x, y, width: size.width, height: size.height};
    });
}
