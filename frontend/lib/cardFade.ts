/**
 * Whether a card has more to show than its height allows (the fade on its foot, globals.css .note-body.more).
 *
 * `scrollHeight` is the full height of the card's content, `clientHeight` what the card shows of it. Browsers
 * round both to whole pixels, so a card whose text fits exactly can read one pixel over; that is not "more".
 */
export const OVERFLOW_SLACK = 1;

export function hasMoreBelow(scrollHeight: number, clientHeight: number): boolean {
  if (!(clientHeight > 0)) return false; // not laid out (hidden, or not yet measured): claim nothing
  return scrollHeight - clientHeight > OVERFLOW_SLACK;
}
