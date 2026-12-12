/**
 * Moving entries by dragging them onto a folder, with the browser's own drag and drop: rows, cards, breadcrumbs and
 * tree nodes are all sources and targets of the same drag. The paths travel in a module variable because a page may
 * only read `dataTransfer` on drop; the type on the transfer is what tells our drag from files off the desktop.
 */
const DRAG_TYPE = 'application/x-mk-drive-paths';

let dragged: string[] = [];

export function startDrag(ev: DragEvent, paths: string[]): void {
  if (!ev.dataTransfer) return;
  dragged = paths;
  ev.dataTransfer.setData(DRAG_TYPE, JSON.stringify(paths));
  ev.dataTransfer.effectAllowed = 'move';
}

/** The drive paths being dragged, or null when the drag is something else (files from the desktop, a text selection). */
export function draggedPaths(ev: DragEvent): string[] | null {
  return ev.dataTransfer?.types.includes(DRAG_TYPE) && dragged.length ? dragged : null;
}

export function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

/** A folder takes a drop unless it is one of the dragged entries, lies inside one, or already holds them. */
export function canDropInto(paths: string[], target: string): boolean {
  return paths.every((p) => p !== target && !target.startsWith(p + '/') && parentPath(p) !== target);
}

/** A row becomes draggable when a mouse presses it: on touch a long press is the context menu, and a swipe scrolls. */
export function armDrag(ev: PointerEvent, el: HTMLElement | null, allowed: boolean): void {
  if (el) el.draggable = allowed && ev.pointerType === 'mouse' && ev.button === 0;
}
