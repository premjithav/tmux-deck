export {};

declare global {
  interface XtermDisposable {
    dispose(): void;
  }

  interface XtermTerminalOptions {
    cursorBlink?: boolean;
    fontSize?: number;
    lineHeight?: number;
    letterSpacing?: number;
    fontFamily?: string;
    scrollback?: number;
    theme?: Record<string, string>;
  }

  class Terminal {
    constructor(options?: XtermTerminalOptions);
    readonly cols: number;
    readonly rows: number;
    readonly modes?: {
      readonly mouseTrackingMode: 'none' | 'x10' | 'vt200' | 'drag' | 'any';
    };
    readonly buffer?: {
      readonly active: {
        readonly type: 'normal' | 'alternate';
      };
    };
    open(parent: HTMLElement): void;
    loadAddon(addon: unknown): void;
    write(data: string | Uint8Array): void;
    scrollLines(amount: number): void;
    focus(): void;
    dispose(): void;
    onData(listener: (data: string) => void): XtermDisposable;
    onResize(listener: (size: { cols: number; rows: number }) => void): XtermDisposable;
    attachCustomKeyEventHandler(customKeyEventHandler: (event: KeyboardEvent) => boolean): void;
    parser?: {
      registerOscHandler(ident: number, callback: (data: string) => boolean | Promise<boolean>): XtermDisposable;
    };
  }

  const FitAddon: {
    FitAddon: new () => {
      fit(): void;
      proposeDimensions(): { cols: number; rows: number } | undefined;
    };
  };

  const CanvasAddon: {
    CanvasAddon: new () => unknown;
  };
}
