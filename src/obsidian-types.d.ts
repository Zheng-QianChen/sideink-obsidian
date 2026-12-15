declare module 'obsidian' {
  export interface PluginManifest {
    id: string;
    name: string;
    version: string;
    minAppVersion: string;
    description: string;
    author: string;
    authorUrl?: string;
    isDesktopOnly?: boolean;
  }

  export const Platform: {
    isDesktopApp: boolean;
    isMobileApp: boolean;
    isWin: boolean;
    isMacOS: boolean;
    isLinux: boolean;
  };

  export class TAbstractFile {
    path: string;
    name: string;
  }

  export class TFile extends TAbstractFile {
    basename: string;
    extension: string;
    stat?: { mtime: number; ctime: number; size: number };
  }

  export class TFolder extends TAbstractFile {
    children: TAbstractFile[];
  }

  export interface EditorPosition {
    line: number;
    ch: number;
  }

  export interface Editor {
    getValue(): string;
    setValue(text: string): void;
    getSelection(): string;
    getCursor(which?: 'from' | 'to' | 'head' | 'anchor'): EditorPosition;
    getLine(line: number): string;
    setCursor(pos: EditorPosition): void;
    replaceRange(replacement: string, from: EditorPosition, to?: EditorPosition, origin?: string): void;
    offsetToPos(offset: number): EditorPosition;
    posToOffset(pos: EditorPosition): number;
    scrollIntoView(range: { from: EditorPosition; to: EditorPosition }, center?: boolean): void;
  }

  export class MarkdownView {
    file: TFile | null;
    editor: Editor;
    contentEl?: HTMLElement;
    containerEl?: HTMLElement;
  }

  export class WorkspaceLeaf {
    view: ItemView;
    setViewState(state: { type: string; active?: boolean }): Promise<void>;
  }

  export class DataAdapter {
    getResourcePath(normalizedPath: string): string;
  }

  export class FileSystemAdapter extends DataAdapter {
    getBasePath(): string;
  }

  export class Vault {
    adapter: DataAdapter;
    read(file: TFile): Promise<string>;
    modify(file: TFile, data: string): Promise<void>;
    process(file: TFile, fn: (data: string) => string): Promise<string>;
    getAbstractFileByPath(path: string): TAbstractFile | null;
    on(name: string, cb: (...args: unknown[]) => void): EventRef;
  }

  export interface EventRef {}

  export class Component {
    onload(): void;
    onunload(): void;
    load(): void;
    unload(): void;
    addChild<T extends Component>(component: T): T;
    removeChild<T extends Component>(component: T): T;
  }

  export class MarkdownRenderer {
    static render(
      app: App,
      markdown: string,
      el: HTMLElement,
      sourcePath: string,
      component: Component,
    ): Promise<void>;
  }

  export class MenuItem {
    setTitle(title: string): this;
    setIcon(icon: string): this;
    onClick(cb: (evt: MouseEvent | KeyboardEvent) => void): this;
  }

  export class Menu {
    addItem(cb: (item: MenuItem) => void): this;
  }

  export class Workspace {
    getActiveFile(): TFile | null;
    getActiveViewOfType<T>(type: new (...args: never[]) => T): T | null;
    getLeavesOfType(type: string): WorkspaceLeaf[];
    getRightLeaf(split: boolean): WorkspaceLeaf | null;
    getLeaf(newLeaf?: boolean | 'tab' | 'split'): WorkspaceLeaf;
    revealLeaf(leaf: WorkspaceLeaf): void;
    openLinkText(linktext: string, sourcePath: string, newLeaf?: boolean): Promise<void>;
    onLayoutReady(cb: () => void): void;
    updateOptions(): void;
    on(name: string, cb: (...args: unknown[]) => void): EventRef;
  }

  export class App {
    vault: Vault;
    workspace: Workspace;
  }

  export class Notice {
    constructor(message: string, timeout?: number);
  }

  export function debounce<T extends unknown[]>(
    cb: (...args: T) => unknown,
    timeout?: number,
    resetTimer?: boolean,
  ): ((...args: T) => void) & { cancel?: () => void };

  export class ItemView extends Component {
    app: App;
    leaf: WorkspaceLeaf;
    containerEl: HTMLElement;
    contentEl: HTMLElement;
    constructor(leaf: WorkspaceLeaf);
    getViewType(): string;
    getDisplayText(): string;
    getIcon(): string;
    onOpen(): Promise<void>;
    onClose(): Promise<void>;
  }

  export class Modal {
    app: App;
    contentEl: HTMLElement;
    constructor(app: App);
    open(): void;
    close(): void;
    onOpen(): void;
    onClose(): void;
  }

  export class Setting {
    constructor(containerEl: HTMLElement);
    setName(name: string): this;
    setDesc(desc: string): this;
    setHeading(): this;
    addText(cb: (text: { setPlaceholder(v: string): unknown; setValue(v: string): unknown; onChange(fn: (v: string) => void): unknown }) => void): this;
    addDropdown(cb: (dd: { addOption(v: string, label: string): unknown; setValue(v: string): unknown; onChange(fn: (v: string) => void): unknown }) => void): this;
    addToggle(cb: (tg: { setValue(v: boolean): unknown; onChange(fn: (v: boolean) => void): unknown }) => void): this;
    addButton(cb: (btn: { setButtonText(v: string): unknown; onClick(fn: () => void): unknown }) => void): this;
  }

  export class PluginSettingTab {
    app: App;
    containerEl: HTMLElement;
    constructor(app: App, plugin: Plugin);
    display(): void;
  }

  export const editorInfoField: unknown;

  export class Plugin extends Component {
    app: App;
    manifest: PluginManifest;
    constructor(app: App, manifest: PluginManifest);
    loadData(): Promise<unknown>;
    saveData(data: unknown): Promise<void>;
    addRibbonIcon(icon: string, title: string, callback: (evt: MouseEvent) => void): HTMLElement;
    addStatusBarItem(): HTMLElement;
    addCommand(cmd: { id: string; name: string; callback?: () => void; editorCallback?: (editor: Editor, view: MarkdownView) => void }): void;
    registerView(type: string, viewCreator: (leaf: WorkspaceLeaf) => ItemView): void;
    registerEditorExtension(extension: unknown): void;
    addSettingTab(tab: PluginSettingTab): void;
    registerEvent(ref: EventRef): void;
    register(cb: () => void): void;
  }
}
