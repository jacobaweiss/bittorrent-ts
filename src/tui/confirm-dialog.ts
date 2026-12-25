import { truncate } from '../text-width';
import { Theme } from '../theme';
import { ChoiceList, Dialog, DialogBody, wrapText } from './dialog';
import { Key } from './keys';

export interface ConfirmDialogOptions {
  title: string;
  question: string;
  /** What else to know before choosing. */
  about?: string;
  /** What the first choice says it does; the other one is Cancel. */
  yes: string;
  /** Chosen: does it. The dialog has closed. */
  run(): void;
}

/** Asks before something that changes several torrents at once (Story 54). */
export class ConfirmDialog implements Dialog {
  closed = false;
  private readonly choices = new ChoiceList(2);

  constructor(private readonly options: ConfirmDialogOptions) {}

  handleKey(key: Key): void {
    const chosen = this.choices.handleKey(key);
    if (key !== 'escape' && key !== 'ctrl-c' && chosen === undefined) return;
    this.closed = true;
    if (chosen === 0) this.options.run();
  }

  render(width: number, _height: number, theme: Theme): DialogBody {
    const { title, question, about, yes } = this.options;
    const lines = [
      ...wrapText(question, width),
      ...(about !== undefined ? wrapText(about, width).map((line) => theme.dim(line)) : []),
      '',
      ...this.choices.render([yes, 'Cancel'], theme),
      '',
      theme.dim('↑↓ choose · enter ok · esc cancel'),
    ];
    return { title, lines: lines.map((line) => truncate(line, width)) };
  }
}
