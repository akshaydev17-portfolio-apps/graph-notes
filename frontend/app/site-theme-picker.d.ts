// The elements site-shell (akshayDev17/site-themes, shell/) serves the page:
// <site-theme-picker>, defined by its /_site/<build>/site.js, and
// <site-slot>, whose content compose() fills at the edge.
import type { DetailedHTMLProps, HTMLAttributes } from 'react';

declare module 'react' {
  namespace JSX {
    interface IntrinsicElements {
      'site-theme-picker': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        /** Keep the "Theme" label for screen readers only. */
        'hide-label'?: '';
        /** Visible label text (default "Theme"). */
        label?: string;
      };
      'site-slot': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        /** Which part compose() fills: "site-path" (the site path switcher) or "site-apps". */
        name: 'site-path' | 'site-apps';
        /** site-path only: the app's own crumbs after its name, as JSON [{ label, href? }]. */
        'data-tail'?: string;
      };
    }
  }
}
