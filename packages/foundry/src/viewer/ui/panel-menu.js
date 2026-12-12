/**
 * @atlas
 * @kind component
 * @partOf feature:viewer
 */
import { html, useRef, useState } from './lib.js';

/** Both edges use a native popover so a narrow or scrolling panel cannot clip the list. */
export function PanelMenu({ side, id = `panel-menu-${side}`, label, trigger, children }) {
  const menu = useRef(null);
  const [open, setOpen] = useState(false);
  const place = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    menu.current.style.top = `${rect.bottom + 4}px`;
    const offset = side === 'left' ? rect.left : window.innerWidth - rect.right;
    menu.current.style[side] = `clamp(6px, ${offset}px, 100vw - var(--panel-menu-width) - 6px)`;
  };
  return html`${trigger({ id, place, open })}
    <div id=${id} ref=${menu} class="panel-menu" role="group" aria-label=${label} popover="auto"
      onToggle=${(event) => setOpen(event.currentTarget.matches(':popover-open'))}>
      ${open && children(() => menu.current.hidePopover())}
    </div>`;
}
