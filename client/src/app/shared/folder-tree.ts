import { ChangeDetectionStrategy, Component, ElementRef, effect, inject, input, output, signal, untracked } from '@angular/core';
import { MkTree, type MkTreeNode } from '@mk-kit/ui/navigation';
import { ApiService } from '../core/api.service';
import { armDrag, canDropInto, draggedPaths, startDrag } from './drag';

interface Node extends MkTreeNode {
  value: string;
  children?: Node[];
}

const PLACEHOLDER = (): Node => ({ label: '…', value: '', disabled: true });
/** A folder node; the placeholder child is what earns it a chevron until it is loaded, so a folder known to have no subfolders gets none. */
const folder = (label: string, value: string, hasDirs = true): Node => ({ label, value, iconName: 'folder', ...(hasDirs ? { children: [PLACEHOLDER()] } : {}) });

/** Lazily loaded directory tree under `root` (a location, or a folder shared with the user); keeps node objects stable so mk-tree keeps its expansion state. */
@Component({
  selector: 'app-folder-tree',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MkTree],
  template: `<mk-tree
    [nodes]="nodes()"
    selectable
    [selected]="current()"
    (selectionChange)="pick($event)"
    (nodeToggle)="toggled($event)"
    (contextmenu)="menu.emit(pathAt($event))"
    (pointerdown)="arm($event)"
    (dragstart)="dragStart($event)"
    (dragover)="dragOver($event)"
    (dragleave)="mark(null)"
    (dragend)="mark(null)"
    (drop)="drop($event)"
    aria-label="Folders"
  />`,
  styles: [
    `
      :host {
        display: block;
        box-sizing: border-box;
        overflow: auto;
        padding: var(--mk-space-2);
      }
      :host ::ng-deep .mk-tree__item.drop {
        outline: var(--mk-border-width-strong) dashed var(--mk-primary);
        outline-offset: calc(-1 * var(--mk-border-width-strong));
      }
    `,
  ],
})
export class FolderTree {
  private readonly api = inject(ApiService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  /** Drive path of the top node: the location name, or a deeper folder when that is all the user may see. */
  readonly root = input.required<string>();
  readonly current = input.required<string>();
  /** Bump to re-read the current folder (and its parent) after something changed. */
  readonly version = input(0);
  /** Folders may be dragged onto one another (the root stays where it is). */
  readonly movable = input(false);
  readonly navigate = output<string>();
  /** A right click (or a long press): the folder under it, null on the empty space. The parent hangs its menu on this element. */
  readonly menu = output<string | null>();
  /** Entries let go over a folder of the tree. */
  readonly dropped = output<{ paths: string[]; to: string }>();

  protected readonly nodes = signal<Node[]>([]);
  private readonly byPath = new Map<string, Node>();
  /** Folders whose children are loaded, or loading: `reveal` awaits a load already in flight instead of walking past it. */
  private readonly loaded = new Map<string, Promise<void>>();

  constructor() {
    effect(() => {
      const root = this.root();
      untracked(() => void this.reset(root));
    });
    effect(() => {
      const cur = this.current();
      untracked(() => void this.reveal(cur));
    });
    effect(() => {
      // 0 is the first render, which `reset` reads itself
      if (!this.version()) return;
      const cur = untracked(() => this.current());
      untracked(() => void this.refresh(cur));
    });
  }

  private async reset(path: string): Promise<void> {
    this.byPath.clear();
    this.loaded.clear();
    const shared = path.includes('/');
    const root: Node = { ...folder(path.split('/').pop() ?? path, path), iconName: shared ? 'users' : 'hard-drive', expanded: true };
    this.byPath.set(path, root);
    this.nodes.set([root]);
    await this.load(root);
    // the root can arrive after the current path did (the location resolves a beat later on a deep link): open the way to it now
    await this.reveal(untracked(() => this.current()));
  }

  private load(node: Node): Promise<void> {
    const pending = this.loaded.get(node.value);
    if (pending) return pending;
    const run = (async () => {
      try {
        const listing = await this.api.ls(node.value, { dirsOnly: true });
        node.children = listing.entries.map((e) => {
          const n = folder(e.name, e.path, e.hasDirs !== false);
          this.byPath.set(e.path, n);
          return n;
        });
      } catch {
        node.children = [];
        this.loaded.delete(node.value);
      }
      this.nodes.set([...this.nodes()]);
    })();
    this.loaded.set(node.value, run);
    return run;
  }

  /**
   * Make sure every ancestor of `path` is loaded and expanded. mk-tree reads a node's
   * `expanded` flag only for objects it has not seen in the previous `nodes` input, and it
   * walks that previous input by reference — so opening a folder that is already on screen
   * means rebuilding the chain from the root down to it with fresh objects, leaving the old
   * ones (and every sibling and child, which keep their identity and state) untouched.
   */
  private async reveal(path: string): Promise<void> {
    const parts = path.split('/');
    let deepest = '';
    let closed = false;
    for (let i = 1; i <= parts.length; i++) {
      const ancestor = parts.slice(0, i).join('/');
      const node = this.byPath.get(ancestor);
      if (!node) break;
      await this.load(node);
      deepest = ancestor;
      if (!node.expanded) closed = true;
    }
    if (closed && deepest) this.reopen(deepest);
  }

  private reopen(path: string): void {
    const parts = path.split('/');
    let root: Node | null = null;
    let parent: Node | null = null;
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/');
      const node = this.byPath.get(p);
      if (!node) break;
      const fresh: Node = { ...node, expanded: true };
      this.byPath.set(p, fresh);
      if (parent) parent.children = (parent.children ?? []).map((c) => (c === node ? fresh : c));
      else root = fresh;
      parent = fresh;
    }
    if (root) this.nodes.set([root]);
  }

  /** Re-read `path` and its parent so renames, moves and new folders show up. */
  private refresh(path: string): Promise<void> {
    return this.refreshDirs([path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null, path]);
  }

  /** Re-read the given folders, where the tree has them open. */
  async refreshDirs(paths: (string | null)[]): Promise<void> {
    for (const p of paths) {
      if (!p) continue;
      const pending = this.loaded.get(p);
      if (!pending) continue;
      // a read still on its way would otherwise land on nodes this one has just replaced, and leave a folder showing "…"
      await pending;
      const node = this.byPath.get(p);
      if (!node) continue;
      const wasExpanded = node.expanded;
      const before = new Map((node.children ?? []).map((c) => [c.value, c]));
      this.loaded.delete(p);
      // drop descendants of this node from the index; load() re-adds the direct children
      for (const key of [...this.byPath.keys()]) if (key.startsWith(p + '/')) this.byPath.delete(key);
      const listing = await this.api.ls(p, { dirsOnly: true }).catch(() => null);
      if (!listing) continue;
      this.loaded.set(p, Promise.resolve());
      node.children = listing.entries.map((e) => {
        const old = before.get(e.path);
        const n: Node = old ?? folder(e.name, e.path, e.hasDirs !== false);
        // a folder that just got (or lost) its first subfolder changes shape: a chevron appears or goes
        if (old && !this.loaded.has(old.value)) {
          if (e.hasDirs === false) delete n.children;
          else if (!n.children) n.children = [PLACEHOLDER()];
        }
        this.byPath.set(e.path, n);
        if (old?.children) for (const c of old.children) if (c.value) this.byPath.set(c.value, c);
        return n;
      });
      node.expanded = wasExpanded;
      this.nodes.set([...this.nodes()]);
    }
  }

  pick(value: unknown): void {
    if (typeof value === 'string' && value && value !== this.current()) this.navigate.emit(value);
  }

  toggled(node: MkTreeNode): void {
    void this.load(node as Node);
  }

  // ---- the folder under the pointer: mk-tree draws flat rows, so a row's path is its label under those of the rows above it, one level up each ----
  private rowAt(ev: Event): HTMLElement | null {
    return (ev.target as HTMLElement).closest<HTMLElement>('.mk-tree__item');
  }

  private pathOf(row: HTMLElement | null): string | null {
    if (!row) return null;
    const level = (el: Element) => Number(el.getAttribute('aria-level'));
    const names: string[] = [];
    let want = level(row);
    for (let el: Element | null = row; el && want > 1; el = el.previousElementSibling) {
      if (level(el) !== want) continue;
      names.unshift(el.querySelector('.mk-tree__label')?.textContent ?? '');
      want--;
    }
    const path = [this.root(), ...names].join('/');
    return this.byPath.has(path) ? path : null;
  }

  protected pathAt(ev: Event): string | null {
    return this.pathOf(this.rowAt(ev));
  }

  // ---- drag and drop ----
  protected arm(ev: PointerEvent): void {
    const row = this.rowAt(ev);
    const path = this.pathOf(row);
    armDrag(ev, row, this.movable() && !!path && path !== this.root());
  }

  protected dragStart(ev: DragEvent): void {
    const path = this.pathAt(ev);
    if (path) startDrag(ev, [path]);
  }

  /** The row a drop would land in, when it may. */
  private target(ev: DragEvent): { row: HTMLElement; path: string; paths: string[] } | null {
    const paths = draggedPaths(ev);
    const row = this.rowAt(ev);
    const path = this.pathOf(row);
    return this.movable() && paths && row && path && canDropInto(paths, path) ? { row, path, paths } : null;
  }

  protected mark(row: HTMLElement | null): void {
    for (const el of this.host.nativeElement.querySelectorAll('.mk-tree__item.drop')) if (el !== row) el.classList.remove('drop');
    row?.classList.add('drop');
  }

  protected dragOver(ev: DragEvent): void {
    const t = this.target(ev);
    this.mark(t?.row ?? null);
    if (!t) return;
    ev.preventDefault();
    ev.dataTransfer!.dropEffect = 'move';
  }

  protected drop(ev: DragEvent): void {
    const t = this.target(ev);
    this.mark(null);
    if (!t) return;
    ev.preventDefault();
    this.dropped.emit({ paths: t.paths, to: t.path });
  }
}
