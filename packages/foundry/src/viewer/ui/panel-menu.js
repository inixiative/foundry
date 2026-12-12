/**
 * @atlas
 * @kind component
 * @partOf feature:viewer
 */
import { html, useRef, useState } from './lib.js';

/** Both edges use a native popover so a narrow or scrolling panel cannot clip the list. */
export function PanelMenu({ side, label, trigger, children }) {
  const menu = useRef(null);
  const [open, setOpen] = useState(false);
  const id = `panel-menu-${side}`;
  const place = (event) => {
    const rect = event.currentTarget.getBoundingClientRect();
    menu.current.style.top = `${rect.bottom + 4}px`;
    menu.current.style[side] = `${side === 'left' ? rect.left : window.innerWidth - rect.right}px`;
  };
  return html`${trigger({ id, place, open })}
    <div id=${id} ref=${menu} class="panel-menu" role="group" aria-label=${label} popover="auto"
      onToggle=${(event) => setOpen(event.currentTarget.matches(':popover-open'))}>
      ${open && children(() => menu.current.hidePopover())}
    </div>`;
}
