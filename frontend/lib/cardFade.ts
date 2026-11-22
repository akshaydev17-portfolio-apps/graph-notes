/**
 * Whether a card has more to show than its height allows (the fade on its foot, globals.css .note-body.more).
 *
 * `textBottom` is where the card's text ends, measured from the top of the area that shows it (its top padding
 * counts; the trailing margin of its last block and the bottom padding do not); `shownHeight` is how tall that
 * area is. Browsers round both to whole pixels, so a card whose text fits exactly can read one pixel over; that
 * is not "more".
 */
export const OVERFLOW_SLACK = 1;

export function hasMoreBelow(textBottom: number, shownHeight: number): boolean {
  if (!(shownHeight > 0)) return false; // not laid out (hidden, or not yet measured): claim nothing
  return textBottom - shownHeight > OVERFLOW_SLACK;
}
